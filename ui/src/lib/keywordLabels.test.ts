import { describe, expect, it } from "vitest";
import { keywordLabels } from "./keywordLabels";

describe("keywordLabels", () => {
  it("names each group by the words that set it apart from the others", () => {
    const [transformers, graphs] = keywordLabels([
      [
        "The model uses attention in every transformer layer.",
        "Attention lets the transformer model weigh tokens.",
        "Attention heads in the transformer model.",
      ],
      [
        "The model stores graph edges between nodes.",
        "Graph traversal visits nodes along edges in the model.",
        "Each graph node in the model keeps its edges.",
      ],
    ]);
    // "model" is in every passage of both groups, so it names neither.
    expect(transformers).toBe("attention · transformer");
    // Words of one passage only ("layer", "tokens") do not name the group either.
    expect(graphs).toBe("edges · graph · nodes");
  });

  it("counts singular and plural together and shows the commoner spelling", () => {
    const [label] = keywordLabels([
      ["Neural networks learn.", "Deep networks generalise.", "A network of layers."],
    ]);
    expect(label).toBe("networks");
  });

  it("does not name a group by a word only one of its passages uses", () => {
    expect(keywordLabels([["Graph indexes", "Edge lists"]])).toEqual([null]);
  });

  it("names a single passage by its own words", () => {
    expect(keywordLabels([["Bayesian inference"]], { maxWords: 2 })).toEqual([
      "bayesian · inference",
    ]);
  });

  it("skips function words, scholarly furniture and short words", () => {
    expect(
      keywordLabels([["See Fig. 2 et al. in the table of results.", "Fig. 3 et al. in the table, results."]]),
    ).toEqual([null]);
  });

  it("keeps accented and non-Latin words whole", () => {
    expect(keywordLabels([["Économie politique", "économie mondiale"]])).toEqual(["économie"]);
  });
});
