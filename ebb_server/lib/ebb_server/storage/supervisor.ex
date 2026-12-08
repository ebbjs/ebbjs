defmodule EbbServer.Storage.Supervisor do
  @moduledoc """
  Supervisor for the storage layer.

  The `rest_for_one` strategy means if any child crashes, those started
  after it (higher in the list) will be restarted, but those before it
  will not. Two reasons drive the order:

  - A `SystemCache` (or `WatermarkTracker`) failure must rebuild the
    in-memory caches, the in-flight action-id set, and the Writer, so the
    Writer reconciles against the fresh watermark on `init/1`.
  - A Writer-only crash restarts the Writer alone, since nothing is
    ordered after it. The linked Prepare and Committer pools stop with
    it, though a worker already inside `write_batch` may finish late. The
    replacement Writer clears the surviving in-flight ids and treats
    every unresolved claim as orphaned on `init/1`.

  ## What a Writer-only restart cannot repair

  A range is durable before the Writer applies it to the derived
  structures: the grant, membership, group-apps and entity-model caches,
  and the component existence index. A raise there escalates, but a
  process death does not restart anything ordered before the Writer, and
  those structures would stay behind the log. `EbbServer.Storage.AppliedRanges`
  records which committed ranges they are known to hold; it is owned by
  `SystemCache.Children`, so it survives a Writer-only restart and is
  recreated by a cache rebuild. A replacement Writer replays every range the
  record does not cover — including a range whose write landed and was then
  abandoned — before it serves a write. Every structure applied after the
  durable commit is covered by that one record, so a new one joins the same
  window without needing its own reconcile.

  ## Restarting over a dying predecessor

  The parent supervisor restarts this tree as soon as it dies, while the
  previous tree's children are still being killed through their links to
  it. Those children hold the registered names the replacements need, and
  the RocksDB handle they are still closing holds the LOCK file. Starting
  immediately therefore fails on `:already_started` or on the lock, and
  each failure burns one of the parent's restarts — so `init/1` waits for
  the predecessor's children to disappear before it starts new ones.
  """

  use Supervisor
  require Logger

  alias EbbServer.Config

  # One name for the ledger, read by both ends: `SystemCache.Children` owns it
  # and the Writer carries it forward.
  @applied_ranges EbbServer.Storage.AppliedRanges

  @writer_defaults [
    watermark_tracker: EbbServer.Storage.WatermarkTracker,
    in_flight_actions: EbbServer.Storage.InFlightActions,
    fan_out_router: EbbServer.Sync.FanOutRouter,
    applied_ranges: @applied_ranges
  ]

  # Long enough for a Writer to finish the commit it is in the middle of,
  # short enough that a wedged predecessor does not block the parent forever.
  @predecessor_timeout_ms 5_000
  @predecessor_poll_ms 20

  def start_link(opts) do
    Supervisor.start_link(__MODULE__, opts, name: __MODULE__)
  end

  def init(opts) do
    data_dir = Keyword.get_lazy(opts, :data_dir, &Config.data_dir/0)
    writer_opts = Keyword.merge(@writer_defaults, Keyword.get(opts, :writer_opts, []))

    # The counter's lifetime is the tree's: `SystemCache` seeds it from the
    # durable log and the Writer claims from it, including across a Writer-only
    # restart. Building it here hands both children the same reference.
    gsn_counter = :atomics.new(1, signed: false)

    children = [
      {EbbServer.Storage.RocksDB, data_dir: data_dir},
      {EbbServer.Storage.SQLite, data_dir: data_dir},
      {EbbServer.Storage.SystemCache, gsn_counter: gsn_counter, applied_ranges: @applied_ranges},
      {EbbServer.Storage.WatermarkTracker, []},
      {EbbServer.Storage.InFlightActions, []},
      {EbbServer.Storage.Writer, Keyword.put_new(writer_opts, :gsn_counter, gsn_counter)}
    ]

    :ok = await_predecessor(Enum.map(children, fn {module, _opts} -> module end))

    Supervisor.init(children, strategy: :rest_for_one)
  end

  # Every child registers itself under its module name, so a live name is a
  # predecessor's child that has not finished dying yet.
  defp await_predecessor(modules) do
    await_predecessor(modules, System.monotonic_time(:millisecond) + @predecessor_timeout_ms)
  end

  defp await_predecessor(modules, deadline) do
    case Enum.filter(modules, &Process.whereis/1) do
      [] ->
        :ok

      still_running ->
        if System.monotonic_time(:millisecond) >= deadline do
          Logger.warning(
            "storage children from the previous tree are still running: #{inspect(still_running)}"
          )

          :ok
        else
          Process.sleep(@predecessor_poll_ms)
          await_predecessor(modules, deadline)
        end
    end
  end
end
