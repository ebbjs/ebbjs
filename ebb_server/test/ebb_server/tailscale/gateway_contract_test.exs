defmodule EbbServer.Tailscale.GatewayContractTest do
  @moduledoc """
  Pins the BEAM half of the gateway contract in
  `test/support/gateway_contract.json`:
  the identity header names `AuthPlug` reads, the payload the node sends to
  tssp, and the exit status the node stops on.

  The halves only meet on the wire, and no automated test can authenticate
  through the gateway without a tailnet. Without this check, renaming a header
  or changing a status on one side would reject every proxied request, or turn
  a fatal error into a restart loop, while every suite stayed green.
  """

  use ExUnit.Case, async: true

  @moduletag :gateway_contract

  alias EbbServer.Sync.AuthPlug
  alias EbbServer.Tailscale.Node

  @contract Path.expand("../../support/gateway_contract.json", __DIR__)
  @fields ~w(login name user_id secret)

  test "AuthPlug reads the names in the gateway contract" do
    headers = headers!()
    names = AuthPlug.tailscale_header_names()

    for field <- @fields do
      assert String.downcase(names[field]) == String.downcase(headers[field]),
             "header #{inspect(field)} differs between gateway_contract.json " <>
               "(#{inspect(headers[field])}) and AuthPlug (#{inspect(names[field])})"
    end
  end

  test "the gateway identity payload matches the contract" do
    contract = read_contract!()
    headers = contract["headers"]
    identity = Node.gateway_identity("s3cret")

    assert identity["login_header"] == headers["login"]
    assert identity["name_header"] == headers["name"]
    assert identity["user_id_header"] == headers["user_id"]
    assert identity["secret_header"] == headers["secret"]
    assert identity["secret"] == "s3cret"
    assert identity["strip_prefixes"] == headers["stripped_prefixes"]
    assert identity["strip_headers"] == headers["stripped_headers"]
  end

  test "the fatal exit status is the one the node stops on" do
    contract = read_contract!()

    assert Node.fatal_exit_status() == contract["fatal_exit_status"],
           "gateway_contract.json says fatal_exit_status " <>
             "#{inspect(contract["fatal_exit_status"])}, the node stops on " <>
             inspect(Node.fatal_exit_status())

    refute Node.fatal_exit_status() == 2,
           "exit 2 is the Go runtime's status for an unrecovered panic, which must be retried"
  end

  defp headers!, do: read_contract!()["headers"]

  defp read_contract! do
    @contract |> File.read!() |> Jason.decode!()
  end
end
