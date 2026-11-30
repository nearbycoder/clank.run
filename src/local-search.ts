export interface SearchDocument { id: string; title: string; body: string; }
export interface SearchHighlight { text: string; match: boolean; }
export interface LocalSearchHit { id: string; title: readonly SearchHighlight[]; snippet: readonly SearchHighlight[]; score: number; }
export interface LocalSearchResult { hits: readonly LocalSearchHit[]; total: number; truncated: boolean; }
export interface LocalSearchOptions { maxDocuments?: number; maxBytes?: number; }
export interface LocalSearchSettings {
  offset?: number; limit?: number; prefix?: boolean;
  mode?: "all" | "any";
  field?: "all" | "title" | "body";
  ids?: readonly string[];
  exclude?: string;
  phrase?: boolean;
  sort?: "relevance" | "title" | "id";
}
export interface LocalSearchIndex {
  upsert(document: SearchDocument): void;
  remove(id: string): boolean;
  replace(documents: readonly SearchDocument[]): void;
  search(query: string, options?: LocalSearchSettings): LocalSearchResult;
  get(id: string): Readonly<SearchDocument> | undefined;
  clear(): void;
  serialize(): string;
  restore(serialized: string): void;
  readonly size: number;
}
const normalize = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
const NEEDS_JSON_ESCAPE = /[\x00-\x1f"\\\x80-\uffff]/;
function documentJsonBytes(document: SearchDocument): number {
  if (!NEEDS_JSON_ESCAPE.test(document.id) && !NEEDS_JSON_ESCAPE.test(document.title) && !NEEDS_JSON_ESCAPE.test(document.body)) {
    return 29 + document.id.length + document.title.length + document.body.length;
  }
  return utf8ByteLength(JSON.stringify(document));
}
const utf8ByteLength = typeof (globalThis as { Buffer?: { byteLength(value: string, encoding?: string): number } }).Buffer?.byteLength === "function"
  ? (value: string) => (globalThis as unknown as { Buffer: { byteLength(value: string, encoding?: string): number } }).Buffer.byteLength(value, "utf8")
  : (value: string) => encoder.encode(value).length;
const encoder = new TextEncoder();

function isAsciiWord(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 95;
}

const tokens = (text: string): Array<{ term: string; start: number; end: number }> => {
  const len = text.length;
  const output: Array<{ term: string; start: number; end: number }> = [];
  let i = 0;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (code >= 128) {
      return [...text.matchAll(/[\p{L}\p{N}_]+/gu)].map(match => ({
        term: normalize(match[0]),
        start: match.index!,
        end: match.index! + match[0].length,
      }));
    }
    if (!isAsciiWord(code)) { i++; continue; }
    const start = i;
    let hasUpper = code >= 65 && code <= 90;
    i++;
    while (i < len) {
      const next = text.charCodeAt(i);
      if (next >= 128) {
        return [...text.matchAll(/[\p{L}\p{N}_]+/gu)].map(match => ({
          term: normalize(match[0]),
          start: match.index!,
          end: match.index! + match[0].length,
        }));
      }
      if (!isAsciiWord(next)) break;
      if (next >= 65 && next <= 90) hasUpper = true;
      i++;
    }
    const raw = text.slice(start, i);
    output.push({ term: hasUpper ? raw.toLowerCase() : raw, start, end: i });
  }
  return output;
};

/** Fast ASCII indexing pass that avoids intermediate token objects and regex scans. */
function indexFieldTerms(
  text: string,
  isTitle: boolean,
  terms: Map<string, { title: number; body: number }>,
): boolean {
  const len = text.length;
  let i = 0;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (code >= 128) return false;
    if (!isAsciiWord(code)) { i++; continue; }
    const start = i;
    let hasUpper = code >= 65 && code <= 90;
    i++;
    while (i < len) {
      const next = text.charCodeAt(i);
      if (next >= 128) return false;
      if (!isAsciiWord(next)) break;
      if (next >= 65 && next <= 90) hasUpper = true;
      i++;
    }
    const raw = text.slice(start, i);
    const term = hasUpper ? raw.toLowerCase() : raw;
    let freq = terms.get(term);
    if (freq === undefined) {
      freq = isTitle ? { title: 1, body: 0 } : { title: 0, body: 1 };
      terms.set(term, freq);
    } else if (isTitle) freq.title++;
    else freq.body++;
  }
  return true;
}

/** A bounded, browser/server inverted index. Index only records the caller is allowed to see. */
export function createLocalSearchIndex(options: LocalSearchOptions = {}): LocalSearchIndex {
  const maximum = options.maxDocuments ?? 10000, byteLimit = options.maxBytes ?? 16 * 1024 * 1024;
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 50000 || !Number.isSafeInteger(byteLimit) || byteLimit < 1024 || byteLimit > 64 * 1024 * 1024) throw new TypeError("Invalid local search limits.");
  type Frequency = { title: number; body: number };
  type Entry = { document: SearchDocument; bytes: number; terms: Map<string, Frequency> };
  let documents = new Map<string, Entry>();
  let inverted = new Map<string, Map<string, Frequency>>(), bytes = 0;
  let vocabulary: string[] | undefined;
  const weight = (frequency: Frequency, field: string) => field === "title" ? frequency.title * 5 : field === "body" ? frequency.body : frequency.title * 5 + frequency.body;
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const prepare = (input: SearchDocument) => {
    if (!input || typeof input.id !== "string" || !input.id || input.id.length > 200 || typeof input.title !== "string" || !input.title.trim() || input.title.length > 300 || typeof input.body !== "string" || input.body.length > 32768) throw new TypeError("A search document needs an ID, title, and bounded body.");
    const document = { id: input.id, title: input.title, body: input.body };
    const size = documentJsonBytes(document);
    const terms = new Map<string, Frequency>();
    let allAscii = indexFieldTerms(document.title, true, terms);
    if (!allAscii) {
      terms.clear();
      for (const token of tokens(document.title)) {
        let frequency = terms.get(token.term);
        if (!frequency) { frequency = { title: 0, body: 0 }; terms.set(token.term, frequency); }
        frequency.title++;
      }
    }
    let bodyAscii = true;
    if (!indexFieldTerms(document.body, false, terms)) {
      bodyAscii = false;
      // Rebuild cleanly if body hit non-ASCII partway through so partial ASCII counts are never doubled.
      terms.clear();
      for (const field of ["title", "body"] as const) for (const token of tokens(document[field])) {
        let frequency = terms.get(token.term);
        if (!frequency) { frequency = { title: 0, body: 0 }; terms.set(token.term, frequency); }
        frequency[field]++;
      }
    }
    // Charge both text and index entries so highly varied input remains bounded.
    let termBytes = 0;
    if (allAscii && bodyAscii) {
      for (const term of terms.keys()) termBytes += term.length + 96;
    } else {
      for (const term of terms.keys()) termBytes += utf8ByteLength(term) + 96;
    }
    return { document: Object.freeze(document), bytes: size + termBytes, terms };
  };
  const remove = (id: string) => {
    const existing = documents.get(id); if (!existing) return false;
    for (const term of existing.terms.keys()) { const entries = inverted.get(term)!; entries.delete(id); if (!entries.size) { inverted.delete(term); vocabulary = undefined; } }
    bytes -= existing.bytes; documents.delete(id); return true;
  };
  const upsert = (input: SearchDocument) => {
    const entry = prepare(input), previous = documents.get(entry.document.id);
    if ((!previous && documents.size >= maximum) || bytes - (previous?.bytes ?? 0) + entry.bytes > byteLimit) throw new RangeError("Local search capacity exceeded.");
    remove(entry.document.id); documents.set(entry.document.id, entry); bytes += entry.bytes;
    for (const [term, weight] of entry.terms) { let entries = inverted.get(term); if (!entries) { entries = new Map(); inverted.set(term, entries); vocabulary = undefined; } entries.set(entry.document.id, weight); }
  };
  const highlight = (text: string, matched: Set<string>, snippet: boolean): readonly SearchHighlight[] => {
    const all = tokens(text), first = all.find(token => matched.has(token.term));
    const start = snippet && first ? Math.max(0, first.start - 60) : 0, end = snippet ? Math.min(text.length, start + 220) : text.length;
    const parts: SearchHighlight[] = []; let at = start;
    if (start) parts.push({ text: "…", match: false });
    for (const token of all) if (token.start >= start && token.end <= end && matched.has(token.term)) {
      if (token.start > at) parts.push({ text: text.slice(at, token.start), match: false });
      parts.push({ text: text.slice(token.start, token.end), match: true }); at = token.end;
    }
    if (at < end) parts.push({ text: text.slice(at, end), match: false });
    if (end < text.length) parts.push({ text: "…", match: false }); return parts;
  };
  const expandTerm = (term: string, allowPrefix: boolean, state: { truncated: boolean }): string[] => {
    const expansions = [term];
    if (allowPrefix) {
      vocabulary ??= [...inverted.keys()].sort();
      let low = 0, high = vocabulary.length;
      while (low < high) { const middle = (low + high) >>> 1; if (vocabulary[middle]! < term) low = middle + 1; else high = middle; }
      for (let at = low; at < vocabulary.length && vocabulary[at]!.startsWith(term); at++) {
        const known = vocabulary[at]!;
        if (known !== term) { if (expansions.length >= 50) { state.truncated = true; break; } expansions.push(known); }
      }
    }
    return expansions;
  };
  const searchMultiTerm = (
    terms: readonly string[],
    mode: string,
    field: string,
    allowPrefix: boolean,
    scope: Set<string> | undefined,
    matched: Set<string>,
    state: { truncated: boolean },
  ): Map<string, number> | undefined => {
    type PostingStep = { postings: Map<string, Frequency>; rarity: number; scale: number };
    const docCountPlus1 = documents.size + 1;
    const steps: Array<{ active: PostingStep[]; est: number }> = [];
    for (let position = 0; position < terms.length; position++) {
      const term = terms[position]!;
      const expansions = expandTerm(term, allowPrefix && position === terms.length - 1, state);
      const active: PostingStep[] = [];
      let est = 0;
      for (let e = 0; e < expansions.length; e++) {
        const expanded = expansions[e]!;
        matched.add(expanded);
        const postings = inverted.get(expanded);
        if (!postings) continue;
        est += postings.size;
        active.push({ postings, rarity: 1 + Math.log(docCountPlus1 / (postings.size + 1)), scale: expanded === term ? 1 : 0.7 });
      }
      if (mode === "all" && est === 0) return undefined;
      steps.push({ active, est });
    }
    if (mode === "all") steps.sort((a, b) => a.est - b.est);
    let candidates: Map<string, number> | undefined;
    for (let sIdx = 0; sIdx < steps.length; sIdx++) {
      const { active, est } = steps[sIdx]!;
      if (!candidates) {
        const matches = new Map<string, number>();
        for (let p = 0; p < active.length; p++) {
          const { postings, rarity, scale } = active[p]!;
          for (const [id, frequency] of postings) {
            const value = weight(frequency, field);
            if (value > 0 && (!scope || scope.has(id))) matches.set(id, (matches.get(id) ?? 0) + rarity * (1 + Math.log(value)) * scale);
          }
        }
        candidates = matches;
      } else if (mode === "any") {
        for (let p = 0; p < active.length; p++) {
          const { postings, rarity, scale } = active[p]!;
          for (const [id, frequency] of postings) {
            const value = weight(frequency, field);
            if (value > 0 && (!scope || scope.has(id))) candidates.set(id, (candidates.get(id) ?? 0) + rarity * (1 + Math.log(value)) * scale);
          }
        }
      } else if (candidates.size * active.length < est) {
        for (const [id, score] of candidates) {
          let add = 0, hit = false;
          for (let p = 0; p < active.length; p++) {
            const entry = active[p]!;
            const frequency = entry.postings.get(id);
            if (frequency !== undefined) {
              const value = weight(frequency, field);
              if (value > 0) { add += entry.rarity * (1 + Math.log(value)) * entry.scale; hit = true; }
            }
          }
          if (hit) candidates.set(id, score + add); else candidates.delete(id);
        }
      } else {
        const matches = new Map<string, number>();
        for (let p = 0; p < active.length; p++) {
          const { postings, rarity, scale } = active[p]!;
          for (const [id, frequency] of postings) {
            if (!candidates.has(id)) continue;
            const value = weight(frequency, field);
            if (value > 0) matches.set(id, (matches.get(id) ?? 0) + rarity * (1 + Math.log(value)) * scale);
          }
        }
        for (const [id, score] of candidates) {
          const add = matches.get(id);
          if (add !== undefined) candidates.set(id, score + add); else candidates.delete(id);
        }
      }
      if (!candidates.size && mode === "all") break;
    }
    return candidates;
  };
  const index: LocalSearchIndex = {
    upsert, remove, get size() { return documents.size; },
    get(id) { return documents.get(id)?.document; },
    clear() { documents.clear(); inverted.clear(); bytes = 0; vocabulary = undefined; },
    replace(inputs) {
      if (!Array.isArray(inputs) || inputs.length > maximum) throw new TypeError("Replacement documents must have unique IDs within the limit.");
      const seenIds = new Set<unknown>();
      for (let i = 0; i < inputs.length; i++) {
        const id = inputs[i]?.id;
        if (seenIds.has(id)) throw new TypeError("Replacement documents must have unique IDs within the limit.");
        seenIds.add(id);
      }
      const nextDocuments = new Map<string, Entry>(), nextInverted = new Map<string, Map<string, Frequency>>();
      let nextBytes = 0;
      for (let i = 0; i < inputs.length; i++) {
        const entry = prepare(inputs[i]!);
        const docId = entry.document.id;
        if (nextDocuments.size >= maximum || nextBytes + entry.bytes > byteLimit) throw new RangeError("Local search capacity exceeded.");
        nextDocuments.set(docId, entry); nextBytes += entry.bytes;
        for (const [term, frequency] of entry.terms) {
          let postings = nextInverted.get(term);
          if (!postings) { postings = new Map(); nextInverted.set(term, postings); }
          postings.set(docId, frequency);
        }
      }
      documents = nextDocuments; inverted = nextInverted; bytes = nextBytes; vocabulary = undefined;
    },
    search(query, settings = {}) {
      if (typeof query !== "string" || query.length > 200) throw new TypeError("Search at most 200 characters.");
      const terms = [...new Set(tokens(query).map(token => token.term))];
      if (terms.length > 12) throw new TypeError("Search at most 12 distinct terms.");
      const offset = settings.offset ?? 0, limit = settings.limit ?? 20;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > maximum || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError("Invalid search page.");
      const mode = settings.mode ?? "all", field = settings.field ?? "all", sort = settings.sort ?? "relevance";
      if ((mode !== "all" && mode !== "any") || (field !== "all" && field !== "title" && field !== "body")
        || (sort !== "relevance" && sort !== "title" && sort !== "id")
        || (settings.prefix !== undefined && typeof settings.prefix !== "boolean")
        || (settings.phrase !== undefined && typeof settings.phrase !== "boolean")) throw new TypeError("Invalid local search settings.");
      if (settings.ids !== undefined && (!Array.isArray(settings.ids) || settings.ids.length > maximum || settings.ids.some(id => typeof id !== "string" || !id || id.length > 200))) throw new TypeError("Invalid search ID scope.");
      if (settings.exclude !== undefined && (typeof settings.exclude !== "string" || settings.exclude.length > 200)) throw new TypeError("Invalid search exclusions.");
      const excluded = settings.exclude ? [...new Set(tokens(settings.exclude).map(token => token.term))] : [];
      if (excluded.length > 12) throw new TypeError("Exclude at most 12 distinct terms.");
      const scope = settings.ids === undefined ? undefined : new Set(settings.ids);
      if (!terms.length || scope?.size === 0) return { hits: [], total: 0, truncated: false };
      let candidates: Map<string, number> | undefined;
      const state = { truncated: false };
      const matched = new Set<string>();
      const allowPrefix = settings.prefix !== false && !settings.phrase;
      if (terms.length === 1) {
        const term = terms[0]!;
        const expansions = expandTerm(term, allowPrefix, state);
        const matches = new Map<string, number>();
        const docCountPlus1 = documents.size + 1;
        for (let e = 0; e < expansions.length; e++) {
          const expanded = expansions[e]!;
          matched.add(expanded); const postings = inverted.get(expanded); if (!postings) continue;
          const rarity = 1 + Math.log(docCountPlus1 / (postings.size + 1)), scale = expanded === term ? 1 : 0.7;
          for (const [id, frequency] of postings) {
            const value = weight(frequency, field);
            if (value > 0 && (!scope || scope.has(id))) matches.set(id, (matches.get(id) ?? 0) + rarity * (1 + Math.log(value)) * scale);
          }
        }
        candidates = matches;
      } else {
        candidates = searchMultiTerm(terms, mode, field, allowPrefix, scope, matched, state);
        if (!candidates) return { hits: [], total: 0, truncated: state.truncated };
      }
      const truncated = state.truncated;
      const phrase = settings.phrase ? tokens(query).map(token => token.term).join(" ") : undefined;
      if (excluded.length > 0 || phrase !== undefined) {
        for (const [id] of candidates ?? []) {
          const entry = documents.get(id)!;
          if (excluded.length > 0 && excluded.some(term => { const frequency = entry.terms.get(term); return frequency && weight(frequency, field) > 0; })) { candidates!.delete(id); continue; }
          if (phrase !== undefined && !(field === "all" ? [entry.document.title, entry.document.body] : [entry.document[field as "title" | "body"]])
            .some(text => (` ${tokens(text).map(token => token.term).join(" ")} `).includes(` ${phrase} `))) candidates!.delete(id);
        }
      }
      const titles = sort === "title" ? new Map([...(candidates ?? [])].map(([id]) => [id, normalize(documents.get(id)!.document.title)])) : undefined;
      const ranked = [...(candidates ?? [])].sort((a, b) => {
        if (sort === "relevance") return b[1] - a[1] || compare(a[0], b[0]);
        const titleOrder = titles ? compare(titles.get(a[0])!, titles.get(b[0])!) : 0;
        return titleOrder || compare(a[0], b[0]);
      });
      return { total: ranked.length, truncated, hits: ranked.slice(offset, offset + limit).map(([id, score]) => { const document = documents.get(id)!.document; return { id, score, title: highlight(document.title, matched, false), snippet: highlight(document.body, matched, true) }; }) };
    },
    serialize() { return JSON.stringify({ version: 1, documents: [...documents.values()].map(entry => entry.document) }); },
    restore(serialized) {
      if (typeof serialized !== "string" || encoder.encode(serialized).length > byteLimit * 2) throw new RangeError("Search snapshot exceeds its limit.");
      const snapshot = JSON.parse(serialized); if (snapshot?.version !== 1 || !Array.isArray(snapshot.documents)) throw new TypeError("Unsupported search snapshot.");
      index.replace(snapshot.documents);
    },
  };
  return index;
}

/** Search field, safe highlighted results, keyboard navigation, and explicit cleanup. */
export function mountLocalSearch(container: HTMLElement, index: LocalSearchIndex, open: (id: string) => void): () => void {
  const document = container.ownerDocument, panel = document.createElement("section"), input = document.createElement("input"), status = document.createElement("p"), list = document.createElement("ul");
  panel.setAttribute("aria-label", "Search records"); input.type = "search"; input.maxLength = 200; input.setAttribute("aria-label", "Search records"); status.setAttribute("role", "status");
  let timer: ReturnType<typeof setTimeout> | undefined, closed = false;
  const render = () => {
    if (closed) return; list.replaceChildren();
    try {
      const result = index.search(input.value); status.textContent = !input.value.trim() ? "Type to search." : `${result.total} results${result.truncated ? "; refine your prefix for complete results" : ""}.`;
      for (const hit of result.hits) {
        const item = document.createElement("li"), button = document.createElement("button"), snippet = document.createElement("p"); button.type = "button";
        for (const [target, parts] of [[button, hit.title], [snippet, hit.snippet]] as const) for (const part of parts) { const node = document.createElement(part.match ? "mark" : "span"); node.textContent = part.text; target.append(node); }
        button.addEventListener("click", () => { if (!closed) open(hit.id); }); item.append(button, snippet); list.append(item);
      }
    } catch { status.textContent = "Search is too complex. Use up to 12 words."; }
  };
  input.addEventListener("input", () => { if (timer) clearTimeout(timer); timer = setTimeout(render, 100); });
  panel.addEventListener("keydown", event => {
    const buttons = [...list.querySelectorAll("button")];
    if (event.key === "Escape") { input.value = ""; render(); input.focus(); }
    else if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); const at = buttons.indexOf(document.activeElement as HTMLButtonElement); const next = at + (event.key === "ArrowDown" ? 1 : -1); if (next < 0) input.focus(); else buttons[Math.min(next, buttons.length - 1)]?.focus(); }
  });
  panel.append(input, status, list); container.append(panel); render();
  return () => { closed = true; if (timer) clearTimeout(timer); panel.remove(); };
}
