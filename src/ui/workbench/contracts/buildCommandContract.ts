import type { CommandContract } from "./types";

export type BuildCommandContractInput = CommandContract;

export function buildCommandContract(
  input: BuildCommandContractInput,
): CommandContract {
  return input;
}
