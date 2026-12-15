defmodule EbbServer.Storage.RangeLedger do
  @moduledoc """
  A public record of contiguous GSN ranges, and the walks that read it.

  A caller records the ranges some policy has *settled* and asks whether every
  GSN up to a value is covered. The ledger has no opinion about what settled
  means: `EbbServer.Storage.AppliedRanges` uses it for the ranges the derived
  structures hold, and `EbbServer.Storage.WatermarkTracker` is the same shape
  with an `:atomics` advance and a prune of what the frontier passed (#879).

  ## Why ranges and not a high-water integer

  The Action log is gated by a resolution frontier, so it has permanent holes
  where a claimed range was abandoned and nothing was stored
  (`EbbServer.Storage.ActionLog`). A counter cannot express "1 and 3, but not
  2", which is a reachable state; `{first, last}` rows can. Recording the
  ranges keeps the hole representable instead of averaging it away.

  ## Adjacent ranges coalesce

  `record/3` folds a range into its neighbours, so a caller that records one
  range per batch holds one row for a contiguous run rather than one row per
  batch. A ledger with no holes therefore holds exactly one row, which is what
  keeps a growing log from growing the table.

  ## Lifetime

  The GenServer owns the table and does nothing else: every public function is
  a direct ETS operation, so a caller on an availability path never makes a
  `GenServer.call`. The table name is published in `:persistent_term` so a
  caller can resolve it without the owner running.
  """

  use GenServer

  @type gsn :: non_neg_integer()
  @type t :: %{ranges: :ets.tab(), name: GenServer.name()}

  @spec start_link(keyword()) :: GenServer.on_start()
  def start_link(opts \\ []) do
    name = Keyword.get(opts, :name, __MODULE__)
    GenServer.start_link(__MODULE__, opts, name: name)
  end

  @doc """
  A handle for the other functions, or `nil` when no owner is running.

  `nil` is the honest answer for "nothing is recorded": a caller can then tell
  "no record" from "an empty record" and never raise on an availability path.
  """
  @spec open(GenServer.name()) :: t() | nil
  def open(name \\ __MODULE__) do
    case :persistent_term.get({name, :ranges}, nil) do
      nil -> nil
      ranges -> %{ranges: ranges, name: name}
    end
  end

  @doc """
  Records `first..last` as covered, folding it into any adjacent range.

  Idempotent and order-independent: recording an already-covered range leaves
  the table unchanged.
  """
  @spec record(gsn(), gsn(), t() | nil) :: :ok
  def record(_first, _last, nil), do: :ok

  def record(first, last, %{ranges: ranges}) when first <= last do
    {first, last} = merge_previous(ranges, first, last)
    {first, last} = merge_next(ranges, first, last)
    :ets.insert(ranges, {first, last})
    :ok
  rescue
    # A stale handle can name a table its owner already deleted.
    ArgumentError -> :ok
  end

  # The nearest range below `first` absorbs this one when it reaches it.
  defp merge_previous(ranges, first, last) do
    case :ets.prev(ranges, first) do
      :"$end_of_table" ->
        {first, last}

      previous_first ->
        case :ets.lookup(ranges, previous_first) do
          [{^previous_first, previous_last}] when previous_last + 1 >= first ->
            :ets.delete(ranges, previous_first)
            {previous_first, max(previous_last, last)}

          _ ->
            {first, last}
        end
    end
  end

  # Symmetric, and run second: a range that bridged two neighbours leaves one
  # pair to fold, which this absorbs.
  defp merge_next(ranges, first, last) do
    case :ets.next(ranges, last) do
      :"$end_of_table" ->
        {first, last}

      next_first when next_first <= last + 1 ->
        case :ets.lookup(ranges, next_first) do
          [{^next_first, next_last}] ->
            :ets.delete(ranges, next_first)
            {first, max(next_last, last)}

          _ ->
            {first, last}
        end

      _ ->
        {first, last}
    end
  end

  @doc """
  Whether every GSN at or below `gsn` is covered.

  Reads the ranges the way a caller asks the question: back from `gsn` until a
  range starting above 0 is reached with nothing below it, or the ranges run
  out. O(number of ranges), not O(gsns) — and a ledger with no holes has one
  range.
  """
  @spec covers?(gsn(), t() | nil) :: boolean()
  def covers?(_gsn, nil), do: false

  def covers?(gsn, %{ranges: ranges}) do
    contiguous?(ranges, gsn)
  rescue
    ArgumentError -> false
  end

  defp contiguous?(_ranges, gsn) when gsn <= 0, do: true

  defp contiguous?(ranges, gsn) do
    case :ets.prev(ranges, gsn + 1) do
      :"$end_of_table" ->
        false

      first ->
        case :ets.lookup(ranges, first) do
          # Reaches `gsn`, so the walk continues below this range.
          [{^first, last}] when last >= gsn -> contiguous?(ranges, first - 1)
          # The nearest range below `gsn` ends before it: that is the hole.
          _ -> false
        end
    end
  end

  @doc """
  The GSN ranges at or below `gsn` the ledger does not cover, ascending.

  `[]` means the ledger covers the prefix through `gsn`. The first range (when
  any) starts at the first uncovered GSN, so a caller can begin its scan there
  rather than at zero. GSN 0 is covered by convention, like `covers?/2`.
  """
  @spec gaps(gsn(), t() | nil) :: [{gsn(), gsn()}]
  def gaps(gsn, _ledger) when gsn <= 0, do: []
  def gaps(gsn, nil), do: [{1, gsn}]

  def gaps(gsn, %{ranges: ranges}) do
    {expected, gaps} =
      ranges
      |> :ets.tab2list()
      |> Enum.sort()
      |> Enum.reduce({1, []}, fn {first, last}, {expected, gaps} ->
        cond do
          first > gsn or last < expected ->
            {expected, gaps}

          first > expected ->
            {max(last + 1, expected), [{expected, first - 1} | gaps]}

          true ->
            {max(last + 1, expected), gaps}
        end
      end)

    gaps = if expected <= gsn, do: [{expected, gsn} | gaps], else: gaps
    Enum.reverse(gaps)
  rescue
    ArgumentError -> [{1, gsn}]
  end

  @doc "The recorded ranges, ascending. Telemetry and test support."
  @spec ranges(t() | nil) :: [{gsn(), gsn()}]
  def ranges(nil), do: []

  def ranges(%{ranges: ranges}) do
    :ets.tab2list(ranges) |> Enum.sort()
  rescue
    ArgumentError -> []
  end

  @impl true
  def init(opts) do
    name = Keyword.get(opts, :name, __MODULE__)
    table = Keyword.fetch!(opts, :table)

    # ETS deletes a table with its owner, so a leftover name belongs to a
    # process still alive under another registration.
    if :ets.whereis(table) != :undefined, do: :ets.delete(table)

    :ets.new(table, [:ordered_set, :public, :named_table, read_concurrency: true])
    :persistent_term.put({name, :ranges}, table)

    {:ok, %{name: name, table: table}}
  end

  @impl true
  def terminate(_reason, state) do
    :ets.delete(state.table)
    :ok
  rescue
    ArgumentError -> :ok
  end
end
