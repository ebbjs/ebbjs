defmodule EbbServer.Tailscale.Node do
  @moduledoc """
  Owns the embedded `tssp` gateway and turns its output into logs.

  The gateway is an ordinary executable rather than an Erlang port-protocol
  peer: the BEAM writes one JSON configuration line to its stdin and reads one
  compact JSON object per line back. stderr is folded into stdout, so a Go log
  line arrives as a non-JSON line and is forwarded instead of decoded. The
  contract stays this narrow — the gateway knows only "login is identity" — so
  either half can be replaced without the other.

  A gateway that exits is restarted with exponential backoff, because the usual
  reason is a control-plane outage the operator cannot act on. An exit the node
  did not fail on is the exception: 0 is a shutdown after stdin closed or a
  terminating signal, and 78 is a failure no retry can fix, so neither is
  restarted. The attempt counter resets on `running`, so a node that never
  reaches the tailnet retries slowly instead of hammering the control plane.

  The node stops itself when tags were requested, Tailscale applied none of
  them, and `EBB_TAILSCALE_REQUIRE_TAGS` is set. A tagged node is the
  deployment that stays signed in; serving untagged would silently expire.
  """

  use GenServer

  require Logger

  @default_backoff_initial_ms 1_000
  @default_backoff_max_ms 60_000

  # One status line is small; the bound exists so a runaway writer cannot make
  # the BEAM buffer without limit. A longer line arrives in fragments: the ones
  # before the final newline are dropped, and the remainder is logged as a
  # single line rather than mistaken for JSON.
  @max_line_bytes 1_048_576

  @expiry_warning_days 14

  # The gateway contract pins this for both sides: tssp exits with it when the
  # next attempt cannot succeed either, so the child is not restarted. Not 2,
  # which is the Go runtime's status for an unrecovered panic.
  @fatal_exit_status 78

  # tssp exits 0 when stdin closes (its shutdown request) and when it is
  # terminated. Neither is a failure, so neither is restarted.
  @clean_exit_status 0

  # The drain budget sits between the gateway's own 3s shutdown and the
  # supervisor's patience, so a draining gateway finishes by itself and a
  # wedged one is killed before the supervisor gives up on the node.
  @shutdown_timeout_ms 5_000
  @shutdown_poll_ms 50
  @child_shutdown_ms 8_000

  @default_tag "tag:ebb"

  @spec start_link(keyword()) :: GenServer.on_start()
  def start_link(opts) do
    {config, opts} = Keyword.pop(opts, :config)

    unless is_map(config) do
      raise ArgumentError,
            "EbbServer.Tailscale.Node needs the resolved tailscale config map as :config"
    end

    GenServer.start_link(__MODULE__, {config, opts}, gen_server_opts(opts))
  end

  @doc false
  # `:transient` is what keeps the `require_tags` stop from hot-looping: a
  # `:permanent` child would be restarted by the supervisor immediately after
  # it stopped on purpose, and a crash still restarts.
  def child_spec(opts) do
    %{
      id: Keyword.get(opts, :name, __MODULE__),
      start: {__MODULE__, :start_link, [opts]},
      restart: :transient,
      shutdown: @child_shutdown_ms
    }
  end

  @spec status(GenServer.server()) :: map() | nil
  def status(server \\ __MODULE__), do: GenServer.call(server, :status)

  @spec last_login_url(GenServer.server()) :: String.t() | nil
  def last_login_url(server \\ __MODULE__), do: GenServer.call(server, :last_login_url)

  @doc false
  # Exposed for the contract test, which pins it against
  # `test/support/gateway_contract.json`.
  def fatal_exit_status, do: @fatal_exit_status

  defp gen_server_opts(opts) do
    case Keyword.get(opts, :name, __MODULE__) do
      nil -> []
      name -> [name: name]
    end
  end

  @impl true
  def init({config, opts}) do
    # Without this the supervisor's shutdown signal kills the process outright
    # and `terminate/2` never runs, so the gateway gets no chance to drain.
    Process.flag(:trap_exit, true)

    state = %{
      config: config,
      backoff_initial_ms: Keyword.get(opts, :backoff_initial_ms, @default_backoff_initial_ms),
      backoff_max_ms: Keyword.get(opts, :backoff_max_ms, @default_backoff_max_ms),
      spawn_opts: Keyword.get(opts, :spawn_opts, []),
      shutdown_timeout_ms: Keyword.get(opts, :shutdown_timeout_ms, @shutdown_timeout_ms),
      port: nil,
      status: nil,
      login_url: nil,
      qr_url: nil,
      attempts: 0
    }

    # A binary deleted after boot makes `Port.open/2` raise here; the
    # supervisor's restart policy is the right ceiling for that, and the
    # boot-time check in `Config.resolve/2` already covers the first start.
    {:ok, open(state)}
  end

  @impl true
  def handle_info({port, {:data, {:eol, line}}}, %{port: port} = state) do
    handle_line(line, state)
  end

  # A line past `@max_line_bytes` cannot be a status object; the gateway is
  # free to keep writing, so the fragment is dropped instead of buffered.
  def handle_info({port, {:data, {:noeol, _partial}}}, %{port: port} = state) do
    {:noreply, state}
  end

  def handle_info({port, {:exit_status, status}}, %{port: port} = state) do
    state = %{state | port: nil}

    cond do
      status == @fatal_exit_status ->
        Logger.error(
          "tssp exited with status #{status} (fatal: the next attempt cannot " <>
            "succeed), so the gateway is not being restarted"
        )

        {:stop, :normal, state}

      status == @clean_exit_status ->
        # A warning, not info: the release image logs at `:warning`, and a
        # gateway that stopped for good must not disappear from the logs.
        Logger.warning("tssp exited cleanly, so the gateway is not being restarted")
        {:stop, :normal, state}

      true ->
        Logger.warning("tssp exited with status #{status}")
        {:noreply, schedule_restart(state)}
    end
  end

  def handle_info(:restart, state), do: {:noreply, open(state)}

  # The port's own exit signal. The `:exit_status` message above already
  # decided whether to restart; this one carries no additional information.
  def handle_info({:EXIT, _port, _reason}, state), do: {:noreply, state}

  # A message from a port this process no longer owns, such as an exit status
  # that arrives after the restart opened a replacement. Ignoring it is what
  # keeps a late message from triggering a second restart.
  def handle_info(_message, state), do: {:noreply, state}

  @impl true
  def handle_call(:status, _from, state), do: {:reply, state.status, state}

  def handle_call(:last_login_url, _from, state), do: {:reply, state.login_url, state}

  @impl true
  def terminate(_reason, state) do
    # A raise here would turn a clean stop into an abnormal exit, which the
    # `:transient` restart policy then restarts.
    try do
      stop_child(state.port, state.shutdown_timeout_ms)
    rescue
      error -> Logger.error("tssp shutdown failed: #{Exception.message(error)}")
    end

    :ok
  end

  defp open(state) do
    port = Port.open({:spawn_executable, env_path()}, port_options(state))
    send_config(port, state.config)
    %{state | port: port}
  end

  defp env_path, do: System.find_executable("env") || "/usr/bin/env"

  # `env -i` gives the gateway exactly what it needs: tsnet reads HOME for its
  # cache, the proxy resolves nothing else, and the tsnet log upload is
  # suppressed because a self-hosted node should not ship logs to Tailscale.
  defp port_options(state) do
    [
      :binary,
      :exit_status,
      :stderr_to_stdout,
      {:line, @max_line_bytes},
      {:args, env_args() ++ [state.config.proxy_bin]}
    ] ++ state.spawn_opts
  end

  defp env_args do
    [
      "-i",
      "PATH=#{System.get_env("PATH") || "/usr/local/bin:/usr/bin:/bin"}",
      "HOME=#{System.get_env("HOME") || "/tmp"}",
      "LANG=C.UTF-8",
      "TS_NO_LOGS_NO_SUPPORT=1"
    ]
  end

  # The identity payload is the only place the gateway learns what to inject.
  # Header names and strip rules are pinned to the checked-in gateway contract
  # by `GatewayContractTest`; a rename fails there instead of 401ing every
  # proxied request.
  @doc false
  @spec gateway_identity(String.t() | nil) :: map()
  def gateway_identity(secret) do
    %{
      "login_header" => "Tailscale-User-Login",
      "name_header" => "Tailscale-User-Name",
      "user_id_header" => "X-Ebb-Tailscale-User-Id",
      "secret_header" => "X-Ebb-Tailscale-Secret",
      "secret" => secret || "",
      "strip_prefixes" => ["tailscale-", "x-ebb-tailscale-"],
      "strip_headers" => ["x-ebb-actor-id"]
    }
  end

  # The stdin payload is the whole contract with the Go side: string keys, and
  # the empty string instead of `null` for an unset option so the Go side keeps
  # plain string fields.
  defp child_config(config) do
    %{
      "state_dir" => config.state_dir,
      "hostname" => config.hostname,
      "auth_key" => config.auth_key || "",
      "control_url" => config.control_url || "",
      "tags" => config.tags,
      "https" => config.https,
      "backend_addr" => config.backend_addr,
      "ephemeral" => false,
      "identity" => gateway_identity(Map.get(config, :proxy_secret)),
      "qr" => config.qr
    }
  end

  # A gateway that is already dying may close before the write lands; its exit
  # status is queued either way, so a refused write is not worth crashing over.
  defp send_config(port, config) do
    Port.command(port, [Jason.encode!(child_config(config)), "\n"])
  rescue
    ArgumentError -> :error
  end

  defp handle_line(line, state) do
    case Jason.decode(line) do
      {:ok, %{"event" => "login", "url" => url}} when is_binary(url) -> login(url, state)
      {:ok, %{"event" => "qr", "url" => url} = event} when is_binary(url) -> qr(event, state)
      {:ok, %{"event" => "running"} = status} -> running(status, state)
      {:ok, %{"event" => "error"} = event} -> error(event, state)
      _not_a_status_event -> forward(line, state)
    end
  end

  # The URL is the one thing the operator needs from a stalled node, so it is
  # logged once per distinct URL: a retrying gateway republishes the same one.
  defp login(url, %{login_url: url} = state), do: {:noreply, state}

  defp login(url, state) do
    Logger.info("tailscale login required: #{url}")
    {:noreply, %{state | login_url: url}}
  end

  defp qr(%{"url" => url}, %{qr_url: url} = state), do: {:noreply, state}

  defp qr(%{"url" => url} = event, state) do
    if state.config.qr, do: print_qr(event)
    {:noreply, %{state | qr_url: url}}
  end

  # Raw output, deliberately not `Logger`: a per-line prefix would destroy the
  # QR the operator is meant to scan from `docker logs`.
  defp print_qr(event) do
    event
    |> Map.get("lines", [])
    |> Enum.each(&IO.puts/1)
  end

  defp running(status, state) do
    Logger.info(serving_message(status))
    state = %{state | status: status, attempts: 0}

    # Key expiry is independent of tags: an untagged node always has one, and a
    # tagged node can still be given an expiring key.
    expiry_warning(status)

    case tag_verdict(state.config, status) do
      :stop -> {:stop, :normal, state}
      :ok -> {:noreply, state}
    end
  end

  defp serving_message(status) do
    "tailscale node is serving #{serving_url(status)} " <>
      "(ips: #{list_text(status["ips"])}, tls: #{tls_text(status)}, " <>
      "tags: #{list_text(status["tags"])})"
  end

  defp serving_url(status), do: status["url"] || "https://#{status["dns_name"]}"

  defp list_text(values) when is_list(values) and values != [], do: Enum.join(values, ",")

  defp list_text(_empty), do: "none"

  defp tls_text(status), do: if(status["tls"] == true, do: "on", else: "off")

  # Tailscale fixes a node's tags at first login. A tag the authorizing user
  # cannot apply, or one that is not in the policy, leaves the node untagged:
  # which of those happened is only visible here, after the fact.
  defp tag_verdict(config, status) do
    requested = config.tags
    applied = applied_tags(status)

    missing = Enum.reject(requested, &(&1 in applied))

    cond do
      missing != [] ->
        warn_tags_not_applied(config, missing, applied)

      applied == [] ->
        warn_untagged(status)
        :ok

      true ->
        :ok
    end
  end

  defp applied_tags(status) do
    case status["tags"] do
      tags when is_list(tags) -> tags
      _absent -> []
    end
  end

  defp warn_tags_not_applied(config, requested, applied) do
    message =
      "tailscale node did not apply the requested tags #{inspect(requested)} " <>
        "(applied: #{inspect(applied)}). A tag the authorizing user cannot apply, or " <>
        "one missing from the policy, registers the node untagged and expiring. Add the " <>
        "tag to the tailnet policy: #{tag_owners_snippet(hd(requested))}. Tags are fixed " <>
        "at first login, so re-authenticate the node for a changed list to take effect."

    if config.require_tags do
      Logger.error(message <> " EBB_TAILSCALE_REQUIRE_TAGS is set, so the gateway is stopping.")
      :stop
    else
      Logger.warning(message)
      :ok
    end
  end

  defp warn_untagged(status) do
    Logger.warning(
      "tailscale node is untagged, so its key expires #{expiry_text(status)}. " <>
        "Tag the node to stay signed in without operator attention: " <>
        tag_owners_snippet(@default_tag)
    )
  end

  defp tag_owners_snippet(tag) do
    ~s("tagOwners": { "#{tag}": ["autogroup:admin"] })
  end

  defp expiry_text(status) do
    case status["key_expiry"] do
      expiry when is_binary(expiry) -> "on #{expiry}"
      _unknown -> "at an unknown time (key expiry unknown)"
    end
  end

  defp expiry_warning(status) do
    with expiry when is_binary(expiry) <- status["key_expiry"],
         {:ok, expires_at, _offset} <- DateTime.from_iso8601(expiry),
         days = DateTime.diff(expires_at, DateTime.utc_now(), :day),
         true <- days <= @expiry_warning_days do
      Logger.warning(
        "tailscale node key expires on #{expiry}, within #{@expiry_warning_days} days. " <>
          "Tag the node or renew the key before it is removed from the tailnet."
      )
    end

    :ok
  end

  defp error(event, state) do
    Logger.error("tssp: #{event["message"] || Jason.encode!(event)}")
    {:noreply, state}
  end

  defp forward(line, state) do
    # tssp prefixes its own lines; tsnet's `UserLogf` lines arrive bare.
    if String.starts_with?(line, "tssp: ") do
      Logger.warning(line)
    else
      Logger.warning("tssp: #{line}")
    end

    {:noreply, state}
  end

  defp schedule_restart(state) do
    attempts = state.attempts + 1
    delay = min(state.backoff_initial_ms * Integer.pow(2, attempts - 1), state.backoff_max_ms)

    Logger.warning("tssp restarting in #{delay}ms (attempt #{attempts})")
    Process.send_after(self(), :restart, delay)

    %{state | attempts: attempts}
  end

  # Closing the port closes the gateway's stdin, which is its shutdown signal:
  # it drains open streams and exits by itself. Killing it immediately would cut
  # that drain short, so the kill is only the backstop for a wedged child. The
  # OS pid has to be read before the port is gone.
  #
  # The probe and the kill go through `sh`, whose `kill` is a builtin: the
  # runtime image installs no procps, so there is no `kill` executable to run.
  defp stop_child(nil, _timeout_ms), do: :ok

  defp stop_child(port, timeout_ms) do
    os_pid = port_os_pid(port)
    close_port(port)

    if os_pid && await_exit(os_pid, timeout_ms) == :timeout do
      kill_os_process(os_pid)
    end

    :ok
  end

  defp await_exit(os_pid, timeout_ms) do
    polls = max(div(timeout_ms, @shutdown_poll_ms), 1)

    script =
      "i=0; while kill -0 #{os_pid} 2>/dev/null; do " <>
        "i=$((i+1)); if [ \"$i\" -ge #{polls} ]; then exit 1; fi; sleep 0.05; done"

    case System.cmd("sh", ["-c", script], stderr_to_stdout: true) do
      {_output, 0} -> :exited
      _timeout -> :timeout
    end
  end

  defp port_os_pid(port) do
    with {:os_pid, os_pid} <- Port.info(port, :os_pid), do: os_pid
  end

  defp close_port(port) do
    Port.close(port)
  rescue
    ArgumentError -> :ok
  end

  defp kill_os_process(os_pid) do
    _ = System.cmd("sh", ["-c", "kill -9 #{os_pid} 2>/dev/null"], stderr_to_stdout: true)
    :ok
  end
end
