defmodule EbbServer.Storage.AppliedRangesRecoveryTest do
  @moduledoc """
  A Writer that dies after the durable commit but before the post-commit
  apply leaves the derived caches missing a committed range (ebbjs/ebbjs#1026).

  `Storage.Supervisor` is `rest_for_one` with the Writer last, so a Writer-only
  crash restarts nothing before it: `GrantCache`, `MembershipCache`,
  `GroupAppsCache`, `entity_models` and the component index would stay behind
  the log until an unrelated `SystemCache` restart. `AppliedRanges` makes that
  gap visible to the replacement Writer, which replays it before serving a
  write. These tests drive the real tree under a real parent and read the
  caches; nothing is mocked and nothing is replayed by hand.
  """

  use ExUnit.Case, async: false
  use EbbServer.Integration.StorageCase

  alias EbbServer.Storage.{
    ActionFormat,
    ActionLog,
    AppliedRanges,
    CacheTables,
    GrantCache,
    RocksDB,
    SystemCache,
    WatermarkTracker,
    Writer
  }

  alias EbbServer.Storage.Supervisor, as: StorageSupervisor
  alias EbbServer.TestHelpers

  @moduletag :capture_log

  # The kill runs inside the Writer, one step after the durable commit and
  # before `apply_post_commit/2`: exactly the window this issue is about.
  def storage_writer_opts do
    kill_switch = :atomics.new(1, signed: false)
    committer_failure = :atomics.new(1, signed: false)
    :persistent_term.put({__MODULE__, :kill_switch}, kill_switch)
    :persistent_term.put({__MODULE__, :committer_failure}, committer_failure)

    [
      after_commit: fn ->
        if :atomics.get(kill_switch, 1) == 1, do: Process.exit(self(), :kill)
      end,
      # A committer that dies before its write leaves GSNs with no stored
      # Action; after its write leaves a durable range the caches never took.
      commit_fn: fn ops, opts ->
        if :atomics.get(committer_failure, 1) == 2 do
          :atomics.put(committer_failure, 1, 0)
          raise "committer died before the write landed"
        end

        result = RocksDB.write_batch(ops, opts)

        if :atomics.get(committer_failure, 1) == 1 do
          :atomics.put(committer_failure, 1, 0)
          raise "committer died after the write landed"
        end

        result
      end
    ]
  end

  setup %{tmp_dir: tmp_dir} do
    # The case starts the tree bare, so nothing rebuilds it. `EbbServer.Application`
    # supervises the tree in production and its restart is the recovery this
    # issue relies on, so own the tree the same way here.
    case Process.whereis(StorageSupervisor) do
      nil -> :ok
      pid -> Supervisor.stop(pid, :normal, 15_000)
    end

    {:ok, parent} =
      Supervisor.start_link(
        [{StorageSupervisor, [data_dir: tmp_dir, writer_opts: storage_writer_opts()]}],
        strategy: :one_for_one,
        max_restarts: 5,
        max_seconds: 30
      )

    on_exit(fn ->
      TestHelpers.safe_stop(parent)
      :persistent_term.erase({__MODULE__, :kill_switch})
      :persistent_term.erase({__MODULE__, :committer_failure})
    end)

    :ok
  end

  describe "a committed range the Writer never applied" do
    test "the rebuilt caches hold the committed put and drop the committed delete" do
      actor_id = unique("a")
      kept_group = unique("g_kept")
      removed_group = unique("g_removed")
      kept_id = unique("gm_kept")
      removed_id = unique("gm_removed")

      # Committed and applied before the window: the delete below removes a
      # grant the caches actually hold, so a missed delete would still
      # authorize it.
      assert {:ok, {1, 1}, []} =
               Writer.write_actions([grant_action(removed_id, actor_id, removed_group)])

      assert granted(removed_id)

      arm_kill!()

      # One batch, durable before the kill: the put and the delete both land
      # in `cf_actions`, and neither reaches a cache.
      assert {:killed, _} =
               catch_exit(
                 Writer.write_actions([
                   grant_action(kept_id, actor_id, kept_group),
                   delete_action(removed_id, actor_id)
                 ])
               )

      assert TestHelpers.wait_until(fn -> rebuilt?(kept_id, removed_id) end),
             "caches never reflected the committed range"

      assert GrantCache.get_permissions(actor_id, removed_group, CacheTables.grants()) == nil

      assert GrantCache.get_permissions(actor_id, kept_group, CacheTables.grants()) == [
               "todo.read"
             ]
    end

    test "the replacement Writer repairs the caches in place, without a rebuild" do
      system_cache_before = Process.whereis(SystemCache)
      writer_before = Process.whereis(Writer)
      assert is_pid(writer_before) and is_pid(system_cache_before)

      repaired_id = unique("gm")

      # Committed before the window and applied, so the frontier has proof.
      assert {:ok, {1, 1}, []} =
               Writer.write_actions([grant_action(unique("gm"), unique("a"), unique("g"))])

      arm_kill!()

      assert {:killed, _} =
               catch_exit(
                 Writer.write_actions([grant_action(repaired_id, unique("a"), unique("g"))])
               )

      assert TestHelpers.wait_until(fn -> granted(repaired_id) end),
             "the replacement Writer must replay the committed range into the caches"

      # A replay, not a rebuild: nothing ordered before the Writer was
      # disturbed, which is what keeps a Writer crash cheap.
      assert Process.whereis(SystemCache) == system_cache_before
      refute Process.whereis(Writer) == writer_before

      assert AppliedRanges.applied?(
               RocksDB.get_max_gsn(),
               AppliedRanges.open()
             )
    end
  end

  describe "a cache that dies on its own" do
    # The survivor state is the worse one: nothing under `SystemCache.Children`
    # re-reads `cf_actions`, so a restarted cache would come back empty beside
    # survivors holding the committed range, and the position they share would
    # still read as caught up.
    test "rebuilds the cache tree instead of leaving a restarted cache empty" do
      system_cache_before = Process.whereis(SystemCache)
      kept_id = unique("gm")

      assert {:ok, {1, 1}, []} =
               Writer.write_actions([grant_action(kept_id, unique("a"), unique("g"))])

      assert granted(kept_id)
      assert AppliedRanges.applied?(RocksDB.get_max_gsn(), AppliedRanges.open())

      Process.exit(Process.whereis(GrantCache), :kill)

      assert TestHelpers.wait_until(fn ->
               pid = Process.whereis(SystemCache)
               is_pid(pid) and pid != system_cache_before
             end)

      assert TestHelpers.wait_until(fn -> granted(kept_id) end),
             "a rebuilt cache must hold the committed grant"

      assert AppliedRanges.applied?(RocksDB.get_max_gsn(), AppliedRanges.open())
    end
  end

  test "a Writer restart with no gap keeps the cache tree" do
    system_cache_before = Process.whereis(SystemCache)
    watermark_before = Process.whereis(WatermarkTracker)
    kept_id = unique("gm")

    assert {:ok, {1, 1}, []} =
             Writer.write_actions([grant_action(kept_id, unique("a"), unique("g"))])

    assert granted(kept_id)
    assert AppliedRanges.applied?(RocksDB.get_max_gsn(), AppliedRanges.open())

    restart_writer()

    # The record covers the whole log, so the replacement Writer has nothing
    # to replay and must start against the caches it was given.
    assert Process.whereis(SystemCache) == system_cache_before
    assert Process.whereis(WatermarkTracker) == watermark_before
    assert granted(kept_id)
  end

  # The regression the counter could not express: a range lands durably, is
  # abandoned so the caches never take it, and a later batch applies. A
  # high-water mark would walk past the hole and read as complete.
  test "a committed range abandoned after its write landed is replayed, not skipped" do
    lost_id = unique("gm")
    kept_id = unique("gm_after")

    assert {:ok, {1, 1}, []} =
             Writer.write_actions([grant_action(unique("gm_before"), unique("a"), unique("g"))])

    arm_fail_after_write!()

    # GSN 2 is durable but the committer dies, so the range is abandoned and
    # the caches never take this grant.
    assert {:error, _} = Writer.write_actions([grant_action(lost_id, unique("a"), unique("g"))])
    assert RocksDB.get_max_gsn() == 2
    refute granted(lost_id)

    # GSN 3 applies cleanly and must not imply GSN 2.
    assert {:ok, {3, 3}, []} =
             Writer.write_actions([grant_action(kept_id, unique("a"), unique("g"))])

    refute granted(lost_id)

    restart_writer()

    assert TestHelpers.wait_until(fn -> granted(lost_id) end),
           "the abandoned-but-durable range must be replayed, not skipped as a hole"

    assert granted(kept_id)
  end

  # The mirror of the test above: a range abandoned before its write leaves
  # GSNs with no stored Action. The gap is checked on its own and stays
  # unclaimed, so a late write can still fill it, without replaying the
  # already-applied tail on every Writer start.
  test "an abandoned range with nothing stored does not replay the tail again" do
    abandoned_id = unique("gm_abandoned")

    leading =
      for _ <- 1..50 do
        grant_action(unique("gm_before"), unique("a"), unique("g"))
      end

    assert {:ok, {1, 50}, []} = Writer.write_actions(leading)
    assert AppliedRanges.ranges(AppliedRanges.open()) == [{0, 50}]

    arm_fail_before_write!()

    assert {:error, _} =
             Writer.write_actions([grant_action(abandoned_id, unique("a"), unique("g"))])

    assert RocksDB.get_max_gsn() == 50
    assert ActionLog.read(51, 51) == []
    refute granted(abandoned_id)

    tail =
      for _ <- 1..600 do
        grant_action(unique("gm_tail"), unique("a"), unique("g"))
      end

    assert {:ok, {52, 651}, []} = Writer.write_actions(tail)
    assert AppliedRanges.ranges(AppliedRanges.open()) == [{0, 50}, {52, 651}]
    refute AppliedRanges.applied?(RocksDB.get_max_gsn(), AppliedRanges.open())

    reads = trace_action_log_reads(fn -> restart_writer() end)

    assert AppliedRanges.ranges(AppliedRanges.open()) == [{0, 50}, {52, 651}]
    refute AppliedRanges.applied?(RocksDB.get_max_gsn(), AppliedRanges.open())
    # Only the hole is read: the tail's Actions had already reached the caches,
    # so reading from GSN 0 or replaying 52..651 would both be unnecessary work.
    assert reads == [{51, 51}]

    # A later restart still checks only the small hole, never the covered tail.
    assert trace_action_log_reads(fn -> restart_writer() end) == [{51, 51}]
    assert AppliedRanges.ranges(AppliedRanges.open()) == [{0, 50}, {52, 651}]
  end

  # A retired committer can still finish its write after its GSN range was
  # abandoned. Recording an actionless gap as applied would make that late
  # Action permanently invisible to every later Writer start.
  test "a late write into an actionless gap is replayed on the next start" do
    late_id = unique("gm_late")
    kept_id = unique("gm_kept")

    assert {:ok, {1, 1}, []} =
             Writer.write_actions([grant_action(kept_id, unique("a"), unique("g"))])

    arm_fail_before_write!()

    assert {:error, _} =
             Writer.write_actions([
               grant_action(unique("gm_abandoned"), unique("a"), unique("g"))
             ])

    assert {:ok, {3, 3}, []} =
             Writer.write_actions([grant_action(unique("gm_after"), unique("a"), unique("g"))])

    assert AppliedRanges.ranges(AppliedRanges.open()) == [{0, 1}, {3, 3}]

    assert trace_action_log_reads(fn -> restart_writer() end) == [{2, 2}]
    assert AppliedRanges.ranges(AppliedRanges.open()) == [{0, 1}, {3, 3}]

    # Simulate the retired committer's durable write landing after the scan.
    put_stored_action(2, grant_action(late_id, unique("a"), unique("g")))
    refute granted(late_id)

    restart_writer()

    assert TestHelpers.wait_until(fn -> granted(late_id) end),
           "a late write in the gap must be applied, not hidden as a claimed hole"

    assert AppliedRanges.ranges(AppliedRanges.open()) == [{0, 3}]
  end

  test "a Writer start with a covered ledger does not read the log" do
    kept_id = unique("gm")

    assert {:ok, {1, 1}, []} =
             Writer.write_actions([grant_action(kept_id, unique("a"), unique("g"))])

    assert AppliedRanges.applied?(RocksDB.get_max_gsn(), AppliedRanges.open())

    reads = trace_action_log_reads(fn -> restart_writer() end)

    assert reads == []
  end

  defp arm_fail_after_write! do
    :atomics.put(:persistent_term.get({__MODULE__, :committer_failure}), 1, 1)
  end

  defp arm_fail_before_write! do
    :atomics.put(:persistent_term.get({__MODULE__, :committer_failure}), 1, 2)
  end

  defp arm_kill! do
    :atomics.put(:persistent_term.get({__MODULE__, :kill_switch}), 1, 1)
  end

  defp await_writer_ready do
    case Process.whereis(Writer) do
      nil -> raise "Writer is not running"
      pid -> :sys.get_state(pid)
    end
  end

  defp restart_writer do
    writer_before = Process.whereis(Writer)
    Process.exit(writer_before, :kill)

    assert TestHelpers.wait_until(fn ->
             pid = Process.whereis(Writer)
             is_pid(pid) and pid != writer_before
           end)

    await_writer_ready()
  end

  defp trace_action_log_reads(fun) do
    :erlang.trace_pattern({ActionLog, :read, 3}, true, [])
    :erlang.trace(:existing, true, [:call])
    :erlang.trace(:new, true, [:call])

    try do
      fun.()
    after
      :erlang.trace(:existing, false, [:call])
      :erlang.trace(:new, false, [:call])
      :erlang.trace_pattern({ActionLog, :read, 3}, false, [])
    end

    drain_action_log_traces([])
  end

  defp drain_action_log_traces(acc) do
    receive do
      {:trace, _pid, :call, {ActionLog, :read, [from_gsn, to_gsn | _]}} ->
        drain_action_log_traces([{from_gsn, to_gsn} | acc])
    after
      100 -> Enum.reverse(acc)
    end
  end

  defp put_stored_action(gsn, action) do
    frame =
      action
      |> ActionFormat.build()
      |> ActionFormat.encode()
      |> ActionFormat.frame([])

    assert :ok =
             RocksDB.write_batch([
               {:put, RocksDB.cf_actions(), RocksDB.encode_gsn_key(gsn), frame}
             ])
  end

  defp rebuilt?(kept_id, removed_id) do
    cached(kept_id) not in [nil, :unavailable] and cached(removed_id) == nil
  end

  # The caches die with the tree mid-rebuild; a read against a table that no
  # longer exists is not an answer, it is "not yet".
  defp granted(id), do: cached(id) not in [nil, :unavailable]

  defp cached(id) do
    GrantCache.get_grant(id, CacheTables.grants_by_id())
  rescue
    ArgumentError -> :unavailable
  end

  defp grant_action(grant_id, actor_id, group_id) do
    hlc = TestHelpers.generate_hlc()

    %{
      id: unique("act"),
      actor_id: actor_id,
      hlc: hlc,
      updates: [
        TestHelpers.validated_create(grant_id, "ebb", hlc: hlc),
        TestHelpers.validated_component(grant_id, "ebb/grant", %{
          "value" => %{
            "actor_id" => actor_id,
            "group_id" => group_id,
            "permissions" => ["todo.read"]
          },
          "hlc" => hlc
        })
      ]
    }
  end

  defp delete_action(subject_id, actor_id) do
    %{
      id: unique("act"),
      actor_id: actor_id,
      hlc: TestHelpers.generate_hlc(),
      updates: [TestHelpers.validated_update(%{subject_id: subject_id, method: :delete})]
    }
  end

  defp unique(prefix), do: "#{prefix}_#{System.unique_integer([:positive])}"
end
