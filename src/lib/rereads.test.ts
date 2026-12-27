import { expect, it, vi } from "vitest";
import { rereads } from "./rereads";

it("reads one at a time, once more for whatever changed meanwhile, and not after its end", async () => {
  const waiting: (() => void)[] = [];
  const read = vi.fn(() => new Promise<void>((resolve, reject) => waiting.push(read.mock.calls.length === 1 ? () => reject(new Error("away")) : resolve)));
  const settle = async () => { waiting.shift()!(); await new Promise(resolve => setTimeout(resolve)); };
  const { again, end } = rereads(read);
  for (let i = 0; i < 5; i++) again();
  expect(read).toHaveBeenCalledOnce();
  await settle();
  expect(read).toHaveBeenCalledTimes(2);
  await settle();
  expect(read).toHaveBeenCalledTimes(2);
  again();
  again();
  end();
  await settle();
  again();
  expect(read).toHaveBeenCalledTimes(3);
});
