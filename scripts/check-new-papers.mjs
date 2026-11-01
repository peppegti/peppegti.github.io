#!/usr/bin/env node
// Confronta le pubblicazioni note su Semantic Scholar con content/papers.json
// e prepara le nuove voci da proporre in una Pull Request.
// Fonte: Semantic Scholar Graph API (pubblica, senza chiave necessaria per uso occasionale).
//
// Filtro volutamente selettivo: propone solo pubblicazioni con DOI (quindi
// indicizzate formalmente) e su venue "di un certo livello" (esclude workshop,
// forum, poster...). Chi vuole vedere l'elenco completo può aprire Google Scholar.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PAPERS_PATH = path.join(__dirname, "..", "content", "papers.json");

// Profilo principale + duplicato noto sullo stesso autore (Semantic Scholar
// a volte crea record autore duplicati per la stessa persona).
const AUTHOR_IDS = ["2029351221", "2370003723"];

// Venue/sedi di livello basso da escludere in automatico (workshop, forum, poster...).
// Qualunque cosa non matchi qui finisce comunque nella PR per revisione manuale.
const LOW_TIER_VENUE_RE = /workshop|forum|poster|abstract|nanoscale/i;

function stripDiacritics(str) {
  return str
    .normalize("NFD")
    .split("")
    .filter((ch) => {
      const code = ch.codePointAt(0);
      return !(code >= 0x0300 && code <= 0x036f); // blocco Unicode "Combining Diacritical Marks"
    })
    .join("");
}

function normalizeTitle(t) {
  return stripDiacritics(t.toLowerCase())
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function slugify(s) {
  return stripDiacritics(s.toLowerCase()).replace(/[^a-z0-9]+/g, "");
}

function formatAuthorName(fullName) {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0];
  const last = parts.pop();
  const initials = parts
    .map((p) => p.replace(/\./g, "")[0]?.toUpperCase())
    .filter(Boolean)
    .map((i) => `${i}.`)
    .join("");
  return `${initials} ${last}`;
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} su ${url}`);
  }
  return res.json();
}

async function fetchAuthorPapers(authorId) {
  const fields = "title,year,venue,publicationTypes,authors,externalIds";
  const url = `https://api.semanticscholar.org/graph/v1/author/${authorId}/papers?fields=${fields}&limit=100`;
  const data = await fetchJson(url);
  return data.data || [];
}

function buildCandidate(paper) {
  const title = paper.title?.trim();
  if (!title) return null;
  if (!paper.venue || !paper.year) return null; // niente venue/anno = non citabile
  if (LOW_TIER_VENUE_RE.test(paper.venue)) return null;

  const doi = paper.externalIds?.DOI;
  if (!doi) return null; // niente DOI = non indicizzato formalmente, va escluso

  const isJournal = (paper.publicationTypes || []).includes("JournalArticle");
  const type = isJournal ? "journal" : "conference";

  const authors = (paper.authors || []).map((a) => formatAuthorName(a.name)).join(", ");
  const venue = `${paper.venue}, ${paper.year}`;

  const firstAuthorLast = (paper.authors?.[0]?.name || "unknown").trim().split(/\s+/).pop();
  const firstTitleWord = title.split(/\s+/).find((w) => w.length > 3) || title.split(/\s+/)[0];
  const image = `gallery/paper/${slugify(firstAuthorLast)}${paper.year}${slugify(firstTitleWord)}.png`;

  return {
    type,
    title,
    authors,
    venue,
    image,
    links: { PDF: `https://doi.org/${doi}` },
    _year: paper.year,
  };
}

async function main() {
  const raw = readFileSync(PAPERS_PATH, "utf8");
  const papers = JSON.parse(raw);
  const existingTitles = new Set(papers.map((p) => normalizeTitle(p.title)));

  const allPapers = [];
  for (const authorId of AUTHOR_IDS) {
    try {
      const authorPapers = await fetchAuthorPapers(authorId);
      allPapers.push(...authorPapers);
    } catch (err) {
      console.error(`Impossibile leggere l'autore ${authorId}:`, err.message);
    }
  }

  const seenPaperIds = new Set();
  const candidates = [];

  for (const paper of allPapers) {
    if (paper.paperId && seenPaperIds.has(paper.paperId)) continue;
    if (paper.paperId) seenPaperIds.add(paper.paperId);

    const title = paper.title?.trim();
    if (!title) continue;
    if (existingTitles.has(normalizeTitle(title))) continue;

    const candidate = buildCandidate(paper);
    if (!candidate) continue;

    existingTitles.add(normalizeTitle(title)); // evita duplicati tra i due author id
    candidates.push(candidate);
  }

  const githubOutput = process.env.GITHUB_OUTPUT;

  if (candidates.length === 0) {
    console.log("Nessuna nuova pubblicazione di rilievo trovata su Semantic Scholar.");
    if (githubOutput) writeFileSync(githubOutput, "has_changes=false\n", { flag: "a" });
    return;
  }

  candidates.sort((a, b) => b._year - a._year);
  const cleanCandidates = candidates.map(({ _year, ...rest }) => rest);

  const updated = [...cleanCandidates, ...papers];
  writeFileSync(PAPERS_PATH, JSON.stringify(updated, null, 2) + "\n");

  console.log(`Trovate ${cleanCandidates.length} nuove pubblicazioni di rilievo.`);

  const prBodyLines = [
    "Nuove pubblicazioni con DOI trovate su Semantic Scholar (profilo Giuseppe Sutera) non presenti in `content/papers.json`.",
    "Sono escluse in automatico le voci senza DOI e quelle su venue minori (workshop, forum, poster).",
    "",
    "**Controlla prima di fare il merge**: autori e venue sono estratti automaticamente e possono essere incompleti o mal formattati (es. iniziali dei coautori). Le immagini puntano a file che probabilmente non esistono ancora e mostreranno il placeholder finché non aggiungi il file reale in `gallery/paper/`.",
    "",
    ...cleanCandidates.map((c) => `- **${c.title}** — ${c.venue}`),
  ];

  if (githubOutput) {
    writeFileSync(githubOutput, "has_changes=true\n", { flag: "a" });
    const delimiter = "PR_BODY_EOF";
    writeFileSync(
      githubOutput,
      `pr_body<<${delimiter}\n${prBodyLines.join("\n")}\n${delimiter}\n`,
      { flag: "a" }
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
