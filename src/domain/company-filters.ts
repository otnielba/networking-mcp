/**
 * Company-search FILTER vocabularies + resolvers. Pure — no IO; unit-tested.
 *
 * All three company facets are honored by a raw RSC fetch (no rendering) and
 * encode as JSON arrays of string tokens in the URL (see
 * docs/research/company-search-surface-investigation.md §filters):
 *   companySize=["B","C"]              letter codes A–I
 *   industryCompanyVertical=["4","6"]  numeric LinkedIn V1 industry ids
 *   companyHqGeo=["101620260"]         numeric LinkedIn geo ids
 *
 * The user/LLM passes human NAMES; these tables + resolvers map them to tokens,
 * with a raw-id/code fallback so a value LinkedIn already minted (e.g. a geo id
 * copied from a URL) passes straight through. Geos are a curated subset
 * (countries + major metros) mined once from LinkedIn's own typeahead; anything
 * outside it is reachable by passing the raw geo id.
 */

// ── Company size — verified letter→bracket map (live count sweep) ─────────────

/** Canonical size bracket labels in id order (A…I). The token is the letter. */
export const COMPANY_SIZE_BRACKETS: ReadonlyArray<{ code: string; label: string }> = [
  { code: 'A', label: 'Self-employed' },
  { code: 'B', label: '1-10' },
  { code: 'C', label: '11-50' },
  { code: 'D', label: '51-200' },
  { code: 'E', label: '201-500' },
  { code: 'F', label: '501-1,000' },
  { code: 'G', label: '1,001-5,000' },
  { code: 'H', label: '5,001-10,000' },
  { code: 'I', label: '10,001+' }
]

/** Digits only, for forgiving numeric-bracket matching ("1001-5000" ~ "1,001-5,000"). */
const digits = (s: string): string => s.replace(/[^0-9+]/g, '')

/**
 * Resolve a size input to its letter code, or null. Accepts the letter itself
 * ("B"), the bracket label ("1-10", "1,001-5,000", "10001+"), or "self-employed".
 * Numeric brackets match on digits so separators/spacing don't matter.
 */
export function resolveCompanySize(input: string): string | null {
  const t = input.trim()
  if (/^[A-I]$/i.test(t)) return t.toUpperCase()
  const d = digits(t)
  for (const b of COMPANY_SIZE_BRACKETS) {
    if (b.label.toLowerCase() === t.toLowerCase()) return b.code
    if (d && digits(b.label) === d) return b.code
  }
  if (/self[\s-]?employed/i.test(t)) return 'A'
  return null
}

// ── Industry — LinkedIn V1 taxonomy (147 entries) ────────────────────────────
// id → label. The search facet `industryCompanyVertical` uses these ids
// (id 4 = Computer Software verified live; Banking 41 / Financial Services 43 /
// Semiconductors 7 also match LinkedIn's published V2 doc). Source: LinkedIn's
// classic industry code list.

export const INDUSTRIES: Readonly<Record<number, string>> = {
  1: 'Defense & Space',
  3: 'Computer Hardware',
  4: 'Computer Software',
  5: 'Computer Networking',
  6: 'Internet',
  7: 'Semiconductors',
  8: 'Telecommunications',
  9: 'Law Practice',
  10: 'Legal Services',
  11: 'Management Consulting',
  12: 'Biotechnology',
  13: 'Medical Practice',
  14: 'Hospital & Health Care',
  15: 'Pharmaceuticals',
  16: 'Veterinary',
  17: 'Medical Devices',
  18: 'Cosmetics',
  19: 'Apparel & Fashion',
  20: 'Sporting Goods',
  21: 'Tobacco',
  22: 'Supermarkets',
  23: 'Food Production',
  24: 'Consumer Electronics',
  25: 'Consumer Goods',
  26: 'Furniture',
  27: 'Retail',
  28: 'Entertainment',
  29: 'Gambling & Casinos',
  30: 'Leisure, Travel & Tourism',
  31: 'Hospitality',
  32: 'Restaurants',
  33: 'Sports',
  34: 'Food & Beverages',
  35: 'Motion Pictures and Film',
  36: 'Broadcast Media',
  37: 'Museums and Institutions',
  38: 'Fine Art',
  39: 'Performing Arts',
  40: 'Recreational Facilities and Services',
  41: 'Banking',
  42: 'Insurance',
  43: 'Financial Services',
  44: 'Real Estate',
  45: 'Investment Banking',
  46: 'Investment Management',
  47: 'Accounting',
  48: 'Construction',
  49: 'Building Materials',
  50: 'Architecture & Planning',
  51: 'Civil Engineering',
  52: 'Aviation & Aerospace',
  53: 'Automotive',
  54: 'Chemicals',
  55: 'Machinery',
  56: 'Mining & Metals',
  57: 'Oil & Energy',
  58: 'Shipbuilding',
  59: 'Utilities',
  60: 'Textiles',
  61: 'Paper & Forest Products',
  62: 'Railroad Manufacture',
  63: 'Farming',
  64: 'Ranching',
  65: 'Dairy',
  66: 'Fishery',
  67: 'Primary/Secondary Education',
  68: 'Higher Education',
  69: 'Education Management',
  70: 'Research',
  71: 'Military',
  72: 'Legislative Office',
  73: 'Judiciary',
  74: 'International Affairs',
  75: 'Government Administration',
  76: 'Executive Office',
  77: 'Law Enforcement',
  78: 'Public Safety',
  79: 'Public Policy',
  80: 'Marketing and Advertising',
  81: 'Newspapers',
  82: 'Publishing',
  83: 'Printing',
  84: 'Information Services',
  85: 'Libraries',
  86: 'Environmental Services',
  87: 'Package/Freight Delivery',
  88: 'Individual & Family Services',
  89: 'Religious Institutions',
  90: 'Civic & Social Organization',
  91: 'Consumer Services',
  92: 'Transportation/Trucking/Railroad',
  93: 'Warehousing',
  94: 'Airlines/Aviation',
  95: 'Maritime',
  96: 'Information Technology and Services',
  97: 'Market Research',
  98: 'Public Relations and Communications',
  99: 'Design',
  100: 'Non-Profit Organization Management',
  101: 'Fund-Raising',
  102: 'Program Development',
  103: 'Writing and Editing',
  104: 'Staffing and Recruiting',
  105: 'Professional Training & Coaching',
  106: 'Venture Capital & Private Equity',
  107: 'Political Organization',
  108: 'Translation and Localization',
  109: 'Computer Games',
  110: 'Events Services',
  111: 'Arts and Crafts',
  112: 'Electrical/Electronic Manufacturing',
  113: 'Online Media',
  114: 'Nanotechnology',
  115: 'Music',
  116: 'Logistics and Supply Chain',
  117: 'Plastics',
  118: 'Computer & Network Security',
  119: 'Wireless',
  120: 'Alternative Dispute Resolution',
  121: 'Security and Investigations',
  122: 'Facilities Services',
  123: 'Outsourcing/Offshoring',
  124: 'Health, Wellness and Fitness',
  125: 'Alternative Medicine',
  126: 'Media Production',
  127: 'Animation',
  128: 'Commercial Real Estate',
  129: 'Capital Markets',
  130: 'Think Tanks',
  131: 'Philanthropy',
  132: 'E-Learning',
  133: 'Wholesale',
  134: 'Import and Export',
  135: 'Mechanical or Industrial Engineering',
  136: 'Photography',
  137: 'Human Resources',
  138: 'Business Supplies and Equipment',
  139: 'Mental Health Care',
  140: 'Graphic Design',
  141: 'International Trade and Development',
  142: 'Wine and Spirits',
  143: 'Luxury Goods & Jewelry',
  144: 'Renewables & Environment',
  145: 'Glass, Ceramics & Concrete',
  146: 'Packaging and Containers',
  147: 'Industrial Automation',
  148: 'Government Relations'
}

/** A few modern-label aliases → V1 id, so common current names also resolve. */
const INDUSTRY_ALIASES: Readonly<Record<string, number>> = {
  'software development': 4,
  'it services and it consulting': 96,
  'it services': 96,
  'technology information and internet': 6,
  'tech': 6,
  ai: 4,
  'artificial intelligence': 4,
  fintech: 43,
  'venture capital': 106,
  'private equity': 106,
  vc: 106,
  saas: 4,
  cybersecurity: 118,
  'cyber security': 118,
  cyber: 118,
  infosec: 118,
  'information security': 118,
  'network security': 118,
  healthcare: 14
}

/**
 * Resolve an industry input to its numeric id, or null. Accepts a raw id ("4"),
 * an exact/substring label match ("software" → Computer Software), or a modern
 * alias ("fintech" → Financial Services). Substring is bidirectional so both
 * "computer software" and "software" hit id 4; on multiple matches the shortest
 * label wins (the least-qualified, most-central industry).
 */
export function resolveIndustry(input: string): number | null {
  const t = input.trim().toLowerCase()
  if (/^\d+$/.test(t)) return INDUSTRIES[Number(t)] ? Number(t) : null
  if (INDUSTRY_ALIASES[t]) return INDUSTRY_ALIASES[t]
  let best: { id: number; len: number } | null = null
  for (const [idStr, label] of Object.entries(INDUSTRIES)) {
    const l = label.toLowerCase()
    if (l === t) return Number(idStr)
    if (l.includes(t) || t.includes(l)) {
      if (!best || label.length < best.len) best = { id: Number(idStr), len: label.length }
    }
  }
  return best?.id ?? null
}

// ── Geo — curated countries + major metros, mined from LinkedIn typeahead ─────
// name → numeric geo id. Generated by scripts/mine-geos (build-time use of
// LinkedIn's own geo typeahead) and committed here; anything outside this set is
// still reachable by passing a raw geo id. See GEOS data below.

import { GEOS } from './company-geos'
export { GEOS }

/**
 * Resolve a location input to its numeric geo id, or null. Accepts a raw id
 * ("101620260"), an exact name match, or a substring match against the curated
 * geo names ("tel aviv" → Tel Aviv District); shortest matching name wins.
 */
export function resolveGeo(input: string): string | null {
  const t = input.trim().toLowerCase()
  if (/^\d+$/.test(t)) return t
  let best: { id: string; len: number } | null = null
  for (const [name, id] of Object.entries(GEOS)) {
    const n = name.toLowerCase()
    if (n === t) return id
    if (n.includes(t) || t.includes(n)) {
      if (!best || name.length < best.len) best = { id, len: name.length }
    }
  }
  return best?.id ?? null
}
