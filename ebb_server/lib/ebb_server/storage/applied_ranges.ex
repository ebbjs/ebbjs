defmodule EbbServer.Storage.AppliedRanges do
  @moduledoc """
  Which committed ranges the derived structures are **known** to hold.

  ## What it answers

  `applied?/2` answers "has every committed Update at or below this GSN
  reached `GrantCache`, `MembershipCache`, `GroupAppsCache`,
  `EntityModelCache` and `ComponentEntityIndex`?"

  It is a lower bound, never a claim. The Writer records a range only after
  every structure has taken it, so a `true` is a fact the apply established
  and a `false` only means "not proven". `EbbServer.Storage.Writer.init/1`
  replays every range this does not cover before it serves a write, which is
  how a committed range a previous Writer never applied, and a range whose
  write landed and was then abandoned, both get repaired.

  ## Why this is not the resolution watermark

  The two record opposite things. `EbbServer.Storage.WatermarkTracker` marks a
  range *resolved* — committed **or** deliberately abandoned — because that is
  what gates fan-out; it cannot tell the two apart by design. A range that
  landed durably and was then abandoned is resolved and **not** applied, and
  that is exactly the state this module exists to distinguish
  ([ebbjs#1026](https://github.com/ebbjs/ebbjs/issues/1026)). Sharing its table
  would mark the hole done, and its prune would delete the answers this has to
  keep.

  The storage is `EbbServer.Storage.RangeLedger`: one ordered set of
  `{first, last}` rows plus the walk that reads them. The watermark is the same
  mechanism with an `:atomics` advance and a prune, and should move onto it —
  that unification is [#879](https://github.com/ebbjs/ebbjs/issues/879).

  ## Lifetime

  The owner lives inside `EbbServer.Storage.SystemCache.Children`, so the value
  outlives a Writer-only restart and dies with the caches it describes. That
  pairing is the whole point: a Writer restart keeps the record, a cache
  rebuild creates a fresh one.
  """

  alias EbbServer.Storage.RangeLedger

  @default_table :ebb_applied_ranges

  @doc false
  @spec start_link(keyword()) :: GenServer.on_start()
  def start_link(opts \\ []) do
    RangeLedger.start_link(Keyword.put_new(opts, :table, @default_table))
  end

  @doc false
  def child_spec(opts) do
    %{id: __MODULE__, start: {__MODULE__, :start_link, [opts]}}
  end

  @doc "A handle for the other functions, or `nil` when no owner is running."
  @spec open(GenServer.name()) :: RangeLedger.t() | nil
  def open(name \\ __MODULE__), do: RangeLedger.open(name)

  @doc """
  Records that the committed range `first..last` reached every derived
  structure.

  Called only after the apply finished, so a range is never claimed early.
  """
  @spec record(RangeLedger.gsn(), RangeLedger.gsn(), RangeLedger.t() | nil) :: :ok
  def record(first, last, applied), do: RangeLedger.record(first, last, applied)

  @doc "Whether every GSN at or below `gsn` is known to be applied."
  @spec applied?(RangeLedger.gsn(), RangeLedger.t() | nil) :: boolean()
  def applied?(gsn, applied), do: RangeLedger.covers?(gsn, applied)

  @doc """
  The GSN ranges at or below `gsn` the record does not cover, ascending.

  The first range starts at the first GSN a replay has to consider.
  """
  @spec gaps(RangeLedger.gsn(), RangeLedger.t() | nil) :: [
          {RangeLedger.gsn(), RangeLedger.gsn()}
        ]
  def gaps(gsn, applied), do: RangeLedger.gaps(gsn, applied)

  @doc "The recorded ranges, ascending. Telemetry and test support."
  @spec ranges(RangeLedger.t() | nil) :: [{RangeLedger.gsn(), RangeLedger.gsn()}]
  def ranges(applied), do: RangeLedger.ranges(applied)
end
