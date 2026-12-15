defmodule EbbServer.Storage.DirtyTracker do
  @moduledoc """
  GenServer that owns the dirty set ETS table.

  Tracks which entities need re-materialization. Each mark stores the
  entity ID together with its committed model and a monotonic generation
  stamped when the mark is written: `{entity_id, model, generation}`. The
  recorded model is what lets a query materialize the dirty entities of a
  model without inferring it from the ID — clients own ID generation, so a
  prefix carries no model information.

  A materializer reads the generation before it scans, then clears with
  a compare-and-clear (`clear_dirty/3`): the mark is removed only if the
  stored generation still equals the one observed. A newer mark that
  lands while materialization is in flight has a different generation
  and survives, so the next read re-materializes instead of serving
  stale data forever.

  ## Model index

  The primary table stays keyed by entity id, because `dirty_generation/2`
  and the compare-and-clear are per entity and must remain one atomic ETS
  operation. A second `:bag` table keyed by model, with `{entity_id, mark}`
  values, makes a model scan read only that model's rows instead of the
  whole dirty set. The mark in the index lets a clear remove exactly the
  entry it observed, and a re-mark writes the index before the primary row,
  so a marked entity is never missing from its model's scan. Marks are
  written by a single writer; readers only clear the exact mark they observed.

  ## Provisional marks

  The Writer commits before it can mark a batch, so a plain post-commit
  mark would leave a window in which an entity is clean while SQLite is
  already behind RocksDB. To close it, the Writer writes a *provisional*
  mark (`{:pending, generation}`) before the commit attempt and settles
  it to an ordinary dirty mark once the commit returns. Materializers
  treat a provisional mark as dirty but never clear it; only the Writer
  resolves it. See `mark_pending_batch/2` and `clear_pending_batch/3`.
  """

  use GenServer

  @default_dirty_set_name :ebb_dirty_set
  @index_suffix "_by_model"

  @type entity_mark :: {entity_id :: String.t(), model :: String.t() | nil}
  @type t :: %__MODULE__{
          dirty_set: atom()
        }
  defstruct [:dirty_set]

  @spec start_link(keyword()) :: GenServer.on_start()
  def start_link(opts \\ []) do
    GenServer.start_link(__MODULE__, opts, name: Keyword.get(opts, :name, __MODULE__))
  end

  @spec mark_dirty_batch([entity_mark()], atom()) :: :ok
  def mark_dirty_batch(entities, dirty_set \\ @default_dirty_set_name)
      when is_list(entities) do
    insert_marks(entities, dirty_set, :erlang.unique_integer([:monotonic, :positive]))
  end

  @spec mark_pending_batch([entity_mark()], atom()) :: non_neg_integer()
  def mark_pending_batch(entities, dirty_set \\ @default_dirty_set_name)
      when is_list(entities) do
    generation = :erlang.unique_integer([:monotonic, :positive])
    insert_marks(entities, dirty_set, {:pending, generation})
    generation
  end

  @spec clear_pending_batch([entity_mark()], non_neg_integer(), atom()) :: :ok
  # No default for `dirty_set`: a two-arity call must not silently pass a
  # table where a generation is expected.
  def clear_pending_batch(entities, generation, dirty_set) when is_list(entities) do
    # Matched on the id and this batch's generation, not on the model: a
    # `nil` model in the batch never replaced the model the mark preserved,
    # so the mark's model is not the batch's to predict.
    index = index_table(dirty_set)

    Enum.each(entities, fn {id, _model} ->
      case :ets.lookup(dirty_set, id) do
        [{^id, model, {:pending, ^generation} = pending_mark}] ->
          :ets.delete_object(dirty_set, {id, model, pending_mark})
          delete_index_mark(index, model, id, pending_mark)

        _ ->
          :ok
      end
    end)

    :ok
  end

  @spec settle_all_pending(atom()) :: :ok
  def settle_all_pending(dirty_set \\ @default_dirty_set_name) do
    generation = :erlang.unique_integer([:monotonic, :positive])
    index = index_table(dirty_set)

    dirty_set
    |> :ets.tab2list()
    |> Enum.each(fn
      {entity_id, model, {:pending, _} = pending_mark} ->
        replace_index_mark(index, entity_id, {model, pending_mark}, model, generation)
        :ets.insert(dirty_set, {entity_id, model, generation})

      _settled ->
        :ok
    end)

    :ok
  end

  @spec pending?(term()) :: boolean()
  def pending?({:pending, _generation}), do: true
  def pending?(_mark), do: false

  @spec dirty?(String.t(), atom()) :: boolean()
  def dirty?(entity_id, dirty_set \\ @default_dirty_set_name) do
    dirty_generation(entity_id, dirty_set) != nil
  end

  @spec dirty_generation(String.t(), atom()) :: term()
  def dirty_generation(entity_id, dirty_set \\ @default_dirty_set_name) do
    case :ets.lookup(dirty_set, entity_id) do
      [{^entity_id, _model, mark}] -> mark
      [] -> nil
    end
  end

  @spec dirty_set_name() :: atom()
  def dirty_set_name do
    :persistent_term.get({__MODULE__, :dirty_set}, @default_dirty_set_name)
  end

  @spec size(atom()) :: non_neg_integer()
  def size(dirty_set \\ @default_dirty_set_name) do
    case :ets.info(dirty_set, :size) do
      :undefined -> 0
      size -> size
    end
  end

  @spec clear_dirty(String.t(), term(), atom()) :: :ok
  # No default for `dirty_set`: a two-arity call must not silently pass a
  # table where a generation is expected.
  def clear_dirty(entity_id, observed_generation, dirty_set) do
    index = index_table(dirty_set)

    case :ets.lookup(dirty_set, entity_id) do
      [{^entity_id, model, ^observed_generation}] ->
        :ets.select_delete(dirty_set, [{{entity_id, :_, observed_generation}, [], [true]}])
        delete_index_mark(index, model, entity_id, observed_generation)

      _ ->
        :ok
    end

    :ok
  end

  @spec reset(atom()) :: :ok
  def reset(dirty_set \\ @default_dirty_set_name) do
    ensure_table(dirty_set, [:set, :public, :named_table])
    ensure_table(index_table(dirty_set), [:bag, :public, :named_table])
    clear_table(dirty_set)
    clear_table(index_table(dirty_set))

    :ok
  end

  @spec dirty_entity_ids_for_models([String.t()], atom()) :: [String.t()]
  def dirty_entity_ids_for_models(models, dirty_set \\ @default_dirty_set_name)
      when is_list(models) do
    models = Enum.uniq(models)
    index = index_table(dirty_set)

    case :ets.info(index, :name) do
      :undefined ->
        match_spec = Enum.map(models, fn model -> {{:"$1", model, :_}, [], [:"$1"]} end)
        :ets.select(dirty_set, match_spec)

      _ ->
        Enum.flat_map(models, fn model ->
          :ets.select(index, [{{model, {:"$1", :_}}, [], [:"$1"]}])
        end)
    end
  end

  @spec dirty_entity_ids_for_model(String.t(), atom()) :: [String.t()]
  def dirty_entity_ids_for_model(model, dirty_set \\ @default_dirty_set_name) do
    dirty_entity_ids_for_models([model], dirty_set)
  end

  defp insert_marks(entities, dirty_set, mark) do
    Enum.each(entities, fn {id, model} -> insert_mark(dirty_set, id, model, mark) end)
  end

  defp insert_mark(dirty_set, id, nil, mark) do
    # A mark is one row per id, so a `nil` model would overwrite — and hide —
    # the model an earlier mark recorded, leaving the entity invisible to
    # `dirty_entity_ids_for_model/2`. Keep whatever model the row carries; a
    # materializer can clear the row between the lookup and the update, so
    # restore it with that model, or retry if another mark claimed the id.
    case :ets.lookup(dirty_set, id) do
      [{^id, model, old_mark}] ->
        update_existing_mark(dirty_set, id, model, old_mark, mark)

      [] ->
        unless :ets.insert_new(dirty_set, {id, nil, mark}) do
          insert_mark(dirty_set, id, nil, mark)
        end
    end

    :ok
  end

  defp insert_mark(dirty_set, id, model, mark) do
    index = index_table(dirty_set)

    # Write the index entry first: an entity can then be missing from the
    # model scan only before its mark exists, never after.
    replace_index_mark(index, id, lookup_mark(dirty_set, id), model, mark)
    :ets.insert(dirty_set, {id, model, mark})
    :ok
  end

  defp update_existing_mark(dirty_set, id, model, old_mark, mark) do
    index = index_table(dirty_set)
    replace_index_mark(index, id, {model, old_mark}, model, mark)

    unless :ets.update_element(dirty_set, id, {3, mark}) do
      restore_cleared_mark(dirty_set, index, id, model, mark)
    end
  end

  defp restore_cleared_mark(dirty_set, index, id, model, mark) do
    unless :ets.insert_new(dirty_set, {id, model, mark}) do
      delete_index_mark(index, model, id, mark)
      insert_mark(dirty_set, id, nil, mark)
    end
  end

  defp lookup_mark(dirty_set, id) do
    case :ets.lookup(dirty_set, id) do
      [{^id, model, mark}] -> {model, mark}
      [] -> {nil, nil}
    end
  end

  # `nil` model means "keep the model this row already carries", so a nil
  # replacement never removes an index entry.
  defp replace_index_mark(_index, _id, _old, nil, _mark), do: :ok

  defp replace_index_mark(index, id, {old_model, old_mark}, model, mark) do
    :ets.insert(index, {model, {id, mark}})

    unless old_model == model and old_mark == mark do
      delete_index_mark(index, old_model, id, old_mark)
    end
  end

  defp delete_index_mark(_index, nil, _id, _mark), do: :ok

  defp delete_index_mark(index, model, id, mark) do
    :ets.delete_object(index, {model, {id, mark}})
  end

  defp index_table(dirty_set), do: :"#{dirty_set}#{@index_suffix}"

  defp ensure_table(name, opts) do
    case :ets.info(name, :name) do
      :undefined ->
        try do
          :ets.new(name, opts)
        rescue
          ArgumentError -> :ok
        end

      _ ->
        :ok
    end
  end

  defp clear_table(name) do
    :ets.delete_all_objects(name)
  rescue
    ArgumentError -> :ok
  end

  @impl true
  def init(opts) do
    dirty_set = Keyword.get(opts, :dirty_set, @default_dirty_set_name)
    :persistent_term.put({__MODULE__, :dirty_set}, dirty_set)
    :ets.new(dirty_set, [:set, :public, :named_table])
    :ets.new(index_table(dirty_set), [:bag, :public, :named_table])

    {:ok, %__MODULE__{dirty_set: dirty_set}}
  end

  @impl true
  def terminate(_reason, state) do
    Enum.each([state.dirty_set, index_table(state.dirty_set)], fn table ->
      try do
        :ets.delete(table)
      rescue
        ArgumentError -> :ok
      end
    end)

    :ok
  end
end
