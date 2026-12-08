defmodule EbbServer.Storage.AppliedRangesTest do
  @moduledoc """
  The applied record's policy surface (ebbjs/ebbjs#1026).

  The mechanism — ranges, adjacency, the prefix walk — is `EbbServer.Storage.
  RangeLedger` and is covered there. What is specific to this module is the
  meaning: a range is recorded only once every derived structure has taken it,
  and the answer is a lower bound rather than a claim.
  """

  use ExUnit.Case, async: true

  alias EbbServer.Storage.AppliedRanges

  setup do
    unique = System.unique_integer([:positive])
    name = :"applied_ranges_test_#{unique}"
    table = :"applied_ranges_table_#{unique}"

    {:ok, pid} = AppliedRanges.start_link(name: name, table: table)
    on_exit(fn -> EbbServer.TestHelpers.safe_stop(pid) end)

    %{name: name, applied: AppliedRanges.open(name)}
  end

  test "an empty record contains nothing above zero", ctx do
    assert AppliedRanges.applied?(0, ctx.applied)
    refute AppliedRanges.applied?(1, ctx.applied)
  end

  test "a later range never implies an earlier gap", ctx do
    :ok = AppliedRanges.record(1, 1, ctx.applied)
    :ok = AppliedRanges.record(3, 3, ctx.applied)

    # A range that landed durably and was then abandoned sits exactly here:
    # GSN 3 is applied and GSN 2 is not, and one later batch must not imply
    # otherwise.
    refute AppliedRanges.applied?(2, ctx.applied)
    refute AppliedRanges.applied?(3, ctx.applied)
  end

  test "no owner means no proof", _ctx do
    name = :"applied_ranges_absent_#{System.unique_integer([:positive])}"

    assert AppliedRanges.open(name) == nil
    assert :ok = AppliedRanges.record(1, 1, nil)
    refute AppliedRanges.applied?(1, nil)
    assert AppliedRanges.ranges(nil) == []
  end
end
