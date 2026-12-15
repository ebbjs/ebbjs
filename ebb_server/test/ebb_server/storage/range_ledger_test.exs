defmodule EbbServer.Storage.RangeLedgerTest do
  @moduledoc """
  Unit coverage for the contiguous-range ledger the applied record and (eventually)
  the resolution watermark share (ebbjs/ebbjs#879).

  The ledger holds no policy: it stores ranges and answers "is every GSN up to
  here covered". These tests pin the two properties a caller depends on —
  adjacency coalesces, and a hole is never implied by the ranges above it.
  """

  use ExUnit.Case, async: true

  alias EbbServer.Storage.RangeLedger

  setup do
    unique = System.unique_integer([:positive])
    name = :"range_ledger_test_#{unique}"
    table = :"range_ledger_test_table_#{unique}"

    {:ok, pid} = RangeLedger.start_link(name: name, table: table)
    on_exit(fn -> EbbServer.TestHelpers.safe_stop(pid) end)

    %{name: name, ledger: RangeLedger.open(name)}
  end

  test "an empty ledger covers nothing above zero", ctx do
    assert RangeLedger.covers?(0, ctx.ledger)
    refute RangeLedger.covers?(1, ctx.ledger)
    assert RangeLedger.ranges(ctx.ledger) == []
  end

  test "contiguous ranges coalesce into one row", ctx do
    :ok = RangeLedger.record(1, 1, ctx.ledger)
    :ok = RangeLedger.record(2, 4, ctx.ledger)
    :ok = RangeLedger.record(5, 9, ctx.ledger)

    # One row, not one per record: a long-lived Writer records a range per
    # batch and must not grow the table.
    assert RangeLedger.ranges(ctx.ledger) == [{1, 9}]
    assert RangeLedger.covers?(9, ctx.ledger)
  end

  test "a range recorded out of order bridges its neighbours", ctx do
    :ok = RangeLedger.record(1, 2, ctx.ledger)
    :ok = RangeLedger.record(8, 9, ctx.ledger)
    refute RangeLedger.covers?(9, ctx.ledger)

    :ok = RangeLedger.record(3, 7, ctx.ledger)

    assert RangeLedger.ranges(ctx.ledger) == [{1, 9}]
    assert RangeLedger.covers?(9, ctx.ledger)
  end

  test "a hole is not covered by the ranges above it", ctx do
    :ok = RangeLedger.record(1, 1, ctx.ledger)
    :ok = RangeLedger.record(3, 3, ctx.ledger)

    # The property the ledger exists for: 3 is covered on its own and the
    # prefix still stops at the hole.
    assert RangeLedger.ranges(ctx.ledger) == [{1, 1}, {3, 3}]
    assert RangeLedger.covers?(1, ctx.ledger)
    refute RangeLedger.covers?(2, ctx.ledger)
    refute RangeLedger.covers?(3, ctx.ledger)
  end

  test "recording the same range twice is idempotent", ctx do
    :ok = RangeLedger.record(1, 5, ctx.ledger)
    :ok = RangeLedger.record(1, 5, ctx.ledger)

    assert RangeLedger.ranges(ctx.ledger) == [{1, 5}]
    assert RangeLedger.covers?(5, ctx.ledger)
  end

  test "an overlapping range is absorbed", ctx do
    :ok = RangeLedger.record(1, 5, ctx.ledger)
    :ok = RangeLedger.record(3, 9, ctx.ledger)

    assert RangeLedger.ranges(ctx.ledger) == [{1, 9}]
  end

  test "gaps lists what the covered prefix does not reach", ctx do
    :ok = RangeLedger.record(0, 1, ctx.ledger)
    :ok = RangeLedger.record(3, 5, ctx.ledger)
    :ok = RangeLedger.record(8, 9, ctx.ledger)

    assert RangeLedger.gaps(9, ctx.ledger) == [{2, 2}, {6, 7}]
    assert RangeLedger.gaps(5, ctx.ledger) == [{2, 2}]
    assert RangeLedger.gaps(9, RangeLedger.open(:missing_ledger)) == [{1, 9}]
  end

  test "a restart of the owner starts empty", ctx do
    :ok = RangeLedger.record(1, 10, ctx.ledger)
    assert RangeLedger.covers?(10, ctx.ledger)

    owner = Process.whereis(ctx.name)
    assert :ok = GenServer.stop(owner)

    # A stale handle reads as "not covered" rather than raising: the owner's
    # death is the caller's only signal, and it must not break a read path.
    refute RangeLedger.covers?(1, RangeLedger.open(ctx.name))

    {:ok, restarted} =
      RangeLedger.start_link(
        name: ctx.name,
        table: :"range_ledger_restart_#{System.unique_integer([:positive])}"
      )

    on_exit(fn -> EbbServer.TestHelpers.safe_stop(restarted) end)

    refute RangeLedger.covers?(1, RangeLedger.open(ctx.name))
  end

  test "no owner means no proof", _ctx do
    name = :"range_ledger_absent_#{System.unique_integer([:positive])}"

    assert RangeLedger.open(name) == nil
    assert :ok = RangeLedger.record(1, 1, nil)
    refute RangeLedger.covers?(1, nil)
    assert RangeLedger.ranges(nil) == []
  end
end
