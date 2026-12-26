import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { EMBED_MODEL, LocalEmbedder } from "../src/embedder.ts";

const pipeline = vi.hoisted(() => vi.fn());
vi.mock("@huggingface/transformers", () => ({
  // A write to the shared settings in local-only mode must fail this test.
  env: Object.freeze({}),
  pipeline,
}));

function fixture() {
  pipeline.mockReset();
  const home = mkdtempSync(join(tmpdir(), "agentherd 模型 "));
  onTestFinished(() => rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
  const dir = join(home, "models", EMBED_MODEL);
  const log = vi.fn();
  const embedder = new LocalEmbedder(home, log, { localOnly: true });
  function seed(weights: boolean) {
    mkdirSync(join(dir, "onnx"), { recursive: true });
    for (const file of ["config.json", "tokenizer.json", "tokenizer_config.json"]) {
      writeFileSync(join(dir, file), "{}");
    }
    if (weights) writeFileSync(join(dir, "onnx", "model_quantized.onnx"), "mock");
  }
  return { embedder, dir, home, log, seed };
}

describe("local-only memory vectors", () => {
  it("does not create or download a missing model", async () => {
    const { home, embedder } = fixture();
    expect(await embedder.embed(["example"])).toBeUndefined();
    expect(existsSync(join(home, "models"))).toBe(false);
    expect(pipeline).not.toHaveBeenCalled();
  });

  it("rejects a partial cache before starting the model loader", async () => {
    const { embedder, seed } = fixture();
    seed(false);
    embedder.warm();
    expect(await embedder.embed(["example"])).toBeUndefined();
    expect(pipeline).not.toHaveBeenCalled();
  });

  it("uses the selected local directory, mean pooling and normalized vectors", async () => {
    const { home, dir, embedder, seed } = fixture();
    seed(true);
    const extract = vi.fn(async () => ({
      tolist: () => [
        [1, 0],
        [0, 1],
      ],
    }));
    pipeline.mockResolvedValue(extract);
    embedder.warm();
    const input = ["历史任务", "find previous tasks"];
    expect(await embedder.embed(input)).toEqual([Float32Array.of(1, 0), Float32Array.of(0, 1)]);
    expect(pipeline).toHaveBeenCalledTimes(1);
    expect(pipeline).toHaveBeenCalledWith("feature-extraction", dir, {
      dtype: "q8",
      local_files_only: true,
      cache_dir: join(home, "models"),
    });
    expect(extract).toHaveBeenCalledWith(input, { pooling: "mean", normalize: true });
  });

  it("never retries a corrupt model on a remote host or leaks a loader error", async () => {
    const { dir, embedder, log, seed } = fixture();
    seed(true);
    pipeline.mockRejectedValue(new Error(dir));
    expect(await embedder.embed(["sample"])).toBeUndefined();
    expect(await embedder.embed(["again"])).toBeUndefined();
    expect(pipeline).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("[memory] cannot load the local vector model");
  });
});
