// The tournament side of the extra data: court surface, and the player key the
// store uses. Kept small so the news and archive modules stay separate.

export const key = (name) =>
  (name || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’.\-]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ");

export const legacyKey = (name) => (name || "").toLowerCase().replace(/\./g, "").split(/\s+/).filter(Boolean).join(" ");

// Tournament surfaces that do not change from year to year.
export const SURFACE_WORDS = [
  ["roland garros", "Clay"],
  ["french open", "Clay"],
  ["monte carlo", "Clay"],
  ["monte-carlo", "Clay"],
  ["madrid", "Clay"],
  ["rome", "Clay"],
  ["italian open", "Clay"],
  ["barcelona", "Clay"],
  ["hamburg", "Clay"],
  ["munich", "Clay"],
  ["kitzbuhel", "Clay"],
  ["bastad", "Clay"],
  ["gstaad", "Clay"],
  ["umag", "Clay"],
  ["estoril", "Clay"],
  ["rio", "Clay"],
  ["buenos aires", "Clay"],
  ["santiago", "Clay"],
  ["cordoba", "Clay"],
  ["sao paulo", "Clay"],
  ["montevideo", "Clay"],
  ["geneva", "Clay"],
  ["lyon", "Clay"],
  ["marrakech", "Clay"],
  ["rabat", "Clay"],
  ["budapest", "Clay"],
  ["iasi", "Clay"],
  ["prague", "Clay"],
  ["bucharest", "Clay"],
  ["palermo", "Clay"],
  ["warsaw", "Clay"],
  ["lausanne", "Clay"],
  ["houston", "Clay"],
  ["blumenau", "Clay"],
  ["la paz", "Clay"],
  ["mogi das cruzes", "Clay"],
  ["punta cana", "Clay"],
  ["lima", "Clay"],
  ["guayaquil", "Clay"],
  ["bogota", "Clay"],
  ["cali", "Clay"],
  ["medellin", "Clay"],
  ["campinas", "Clay"],
  ["curitiba", "Clay"],
  ["florianopolis", "Clay"],
  ["porto alegre", "Clay"],
  ["asuncion", "Clay"],
  ["wimbledon", "Grass"],
  ["queens", "Grass"],
  ["queen's", "Grass"],
  ["halle", "Grass"],
  ["eastbourne", "Grass"],
  ["mallorca", "Grass"],
  ["newport", "Grass"],
  ["s-hertogenbosch", "Grass"],
  ["ilkley", "Grass"],
  ["nottingham", "Grass"],
  ["birmingham", "Grass"],
  ["bad homburg", "Grass"],
  ["australian open", "Hard"],
  ["us open", "Hard"],
  ["indian wells", "Hard"],
  ["miami", "Hard"],
  ["canada", "Hard"],
  ["toronto", "Hard"],
  ["montreal", "Hard"],
  ["cincinnati", "Hard"],
  ["shanghai", "Hard"],
  ["paris", "Hard"],
  ["atp finals", "Hard"],
  ["wta finals", "Hard"],
  ["beijing", "Hard"],
  ["tokyo", "Hard"],
  ["dubai", "Hard"],
  ["doha", "Hard"],
  ["rotterdam", "Hard"],
  ["acapulco", "Hard"],
  ["washington", "Hard"],
  ["vienna", "Hard"],
  ["basel", "Hard"],
  ["stockholm", "Hard"],
  ["metz", "Hard"],
  ["antwerp", "Hard"],
  ["astana", "Hard"],
  ["almaty", "Hard"],
  ["wuhan", "Hard"],
  ["singapore", "Hard"],
  ["adelaide", "Hard"],
  ["brisbane", "Hard"],
  ["sydney", "Hard"],
  ["auckland", "Hard"],
  ["chengdu", "Hard"],
  ["hangzhou", "Hard"],
  ["hong kong", "Hard"],
  ["seoul", "Hard"],
  ["osaka", "Hard"],
  ["zhuhai", "Hard"],
  ["dallas", "Hard"],
  ["delray beach", "Hard"],
  ["los cabos", "Hard"],
  ["atlanta", "Hard"],
  ["winston-salem", "Hard"],
  ["sofia", "Hard"],
  ["florence", "Hard"],
  ["naples", "Hard"],
  ["gijon", "Hard"],
  ["tauranga", "Hard"],
  ["guanzate", "Hard"],
  ["hua hin", "Hard"],
  ["limoges", "Hard"],
  ["nonthaburi", "Hard"],
  ["monastir", "Hard"],
  ["sharm el sheikh", "Hard"],
  ["canberra", "Hard"],
  ["noumea", "Hard"],
  ["davis cup", "Hard"],
  ["united cup", "Hard"],
  ["laver cup", "Hard"],
  ["bjc", "Hard"],
];

const GENERIC = new Set([
  "atp", "wta", "itf", "challenger", "mens", "womens", "men", "women", "m15", "m25", "w15", "w25",
  "open", "cup", "round", "of", "final", "finals", "quarter", "semi", "qualifying", "qualifier",
  "singles", "doubles", "the", "championship", "championships", "trophy", "international",
]);

export function normalizeTournament(text) {
  return (text || "")
    .toLowerCase()
    .replace(/\b(19|20)\d{2}\b/g, " ")
    .replace(/[^a-z0-9' ]+/g, " ")
    .split(/\s+/)
    .filter((word) => word && !GENERIC.has(word))
    .join(" ")
    .trim();
}

// "If X wins ... in the 2026 ATP Challenger La Paz Round Of 32, ..." -> tournament name.
export function tournamentFromRules(rules) {
  if (!rules) return null;
  const match = String(rules).match(/in the (\d{4}) (.+?)(?: round| final| quarter| semi| group|,|\.\s|$)/i);
  return match ? `${match[1]} ${match[2]}`.trim() : null;
}

// Whole-word matchers, so "challenger" cannot match "Halle" and "Romania"
// cannot match "Rome". Built once.
const SURFACE_MATCHERS = SURFACE_WORDS.map(([word, surface]) => [
  new RegExp(`(^|[^a-z])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z]|$)`, "i"),
  surface,
]);

// Surface from explicit mention, known-name list, then the imported tournament table.
export function surfaceFor(tournament, table) {
  const text = (tournament || "").toLowerCase();
  if (!text) return null;
  if (/\bclay\b/.test(text)) return "Clay";
  if (/\bgrass\b/.test(text)) return "Grass";
  if (/\bhard(?:\s*court)?\b/.test(text)) return "Hard";
  if (/\bcarpet\b/.test(text)) return "Carpet";
  for (const [matcher, surface] of SURFACE_MATCHERS) {
    if (matcher.test(text)) return surface;
  }
  const normalized = normalizeTournament(tournament);
  if (!normalized) return null;
  const direct = table && table.get(normalized);
  if (direct) return direct;
  // "La Paz Challenger" in the archive vs "La Paz" in the Kalshi rules.
  if (!table) return null;
  for (const [name, surface] of table) {
    if (!name || name.length < 5) continue;
    if (normalized.includes(name) || name.includes(normalized)) return surface;
  }
  return null;
}
