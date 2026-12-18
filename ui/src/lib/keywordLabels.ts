/**
 * Short names for groups of passages, from the words that set each group
 * apart from the others.
 *
 * This is what a group is called when no generated name is coming: generation
 * is switched off or has no model. Each group's words are scored TF-IDF-like —
 * how many of the group's passages use a word, against how many passages of
 * all the groups use it — so a word common to the whole library ("model",
 * "results") loses to one that marks this group out ("attention", "decoder").
 *
 * Counting passages that use a word, rather than every occurrence, keeps one
 * long passage that repeats a word from naming its whole group.
 */

/** Words that say nothing about a topic: English function words, and the
 *  furniture of academic text that every group shares. */
const STOPWORDS = new Set(
  (
    "a about above after again against all also although am among an and another any are " +
    "aren around as at be because been before being below between both but by can cannot " +
    "could did does doing done down during each either else even ever every few for from " +
    "further had has have having he her here hers herself him himself his how however if in " +
    "into is isn it its itself just less let like made make makes many may me might more most " +
    "much must my myself near neither no nor not now of off often on once one only onto or " +
    "other others otherwise our ours ourselves out over own per perhaps rather same see seen " +
    "several shall she should since so some such than that the their theirs them themselves " +
    "then there therefore these they this those though three through thus to too two under " +
    "until up upon us use used uses using very via was we well were what whatever when where " +
    "whereas whether which while who whom whose why will with within without would yet you " +
    "your yours yourself yourselves " +
    // Scholarly apparatus and layout residue.
    "al et etc eg ie fig figs figure figures table tables section sections chapter chapters " +
    "page pages pp vol vols no doi http https www org com pdf ibid cf ed eds edn " +
    "abstract introduction conclusion conclusions appendix references reference cited " +
    "paper papers article study studies author authors result results shown show shows " +
    "case cases first second third new based given following example examples"
  ).split(" "),
);

const WORD = /\p{L}[\p{L}\p{M}'’-]*\p{L}|\p{L}/gu;

/** The words of a passage worth naming a group by, lowercased. */
function wordsOf(text: string): string[] {
  const words: string[] = [];
  for (const match of text.matchAll(WORD)) {
    const word = match[0].toLocaleLowerCase().replace(/[’']s$/u, "");
    if ([...word].length < 3 || STOPWORDS.has(word)) continue;
    words.push(word);
  }
  return words;
}

/** One key for a word's singular and plural ("network", "networks"), so the
 *  two count together and cannot both take a place in the name. */
function stemOf(word: string): string {
  if (word.endsWith("ies") && [...word].length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith("s") && !word.endsWith("ss") && [...word].length > 4) {
    return word.slice(0, -1);
  }
  return word;
}

export interface KeywordLabelOptions {
  /** The most words a name is made of. */
  maxWords?: number;
}

/**
 * A short name for each group in `groups`, each group being the texts of its
 * passages; null for a group with no word that marks it out.
 *
 * Only a word used by at least two of a group's passages can name it, where
 * the group has two or more — a word in one passage is that passage's, not the
 * group's.
 */
export function keywordLabels(
  groups: readonly (readonly string[])[],
  { maxWords = 3 }: KeywordLabelOptions = {},
): (string | null)[] {
  // Per group, per stem: the passages using it, and how often each spelling
  // was written, so the name shows the commoner one.
  const perGroup = groups.map((texts) => {
    const passages = new Map<string, number>();
    const spellings = new Map<string, Map<string, number>>();
    for (const text of texts) {
      const seen = new Set<string>();
      for (const word of wordsOf(text)) {
        const stem = stemOf(word);
        const forms = spellings.get(stem) ?? new Map<string, number>();
        forms.set(word, (forms.get(word) ?? 0) + 1);
        spellings.set(stem, forms);
        if (seen.has(stem)) continue;
        seen.add(stem);
        passages.set(stem, (passages.get(stem) ?? 0) + 1);
      }
    }
    return { size: texts.length, passages, spellings };
  });

  const totalPassages = perGroup.reduce((sum, group) => sum + group.size, 0);
  const passagesUsing = new Map<string, number>();
  for (const group of perGroup) {
    for (const [stem, count] of group.passages) {
      passagesUsing.set(stem, (passagesUsing.get(stem) ?? 0) + count);
    }
  }

  const single = perGroup.length === 1;
  return perGroup.map(({ size, passages, spellings }) => {
    if (size === 0) return null;
    const minimum = Math.min(2, size);
    const scored: { stem: string; score: number }[] = [];
    for (const [stem, count] of passages) {
      if (count < minimum) continue;
      // A word every passage uses tells this group from no other, so it
      // weighs nothing. With one group there is nothing to tell it from, and
      // its own most used words name it.
      const idf = single ? 1 : Math.log(totalPassages / passagesUsing.get(stem)!);
      if (idf <= 0) continue;
      scored.push({ stem, score: (count / size) * idf });
    }
    if (scored.length === 0) return null;
    scored.sort((a, b) => b.score - a.score || a.stem.localeCompare(b.stem));
    return scored
      .slice(0, maxWords)
      .map(({ stem }) => {
        const forms = [...spellings.get(stem)!.entries()];
        forms.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
        return forms[0][0];
      })
      .join(" · ");
  });
}
