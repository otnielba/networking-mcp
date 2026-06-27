/**
 * Curated LinkedIn geo ids (name → numeric id), for the company-search
 * `companyHqGeo` facet. Countries + major metros, mined once from LinkedIn's own
 * geo typeahead (scripts → src/dev/geo-mine.ts) and committed here so there is no
 * runtime typeahead dependency. Anything outside this set is still reachable by
 * passing a raw geo id to search_companies.
 *
 * NOTE: This is the SEED set (verified countries). Regenerate/extend with the geo
 * miner; the miner overwrites this file with the full verified country+metro set.
 */

export const GEOS: Readonly<Record<string, string>> = {
  // Countries (ids cross-checked against references; Israel verified live)
  'United States': '103644278',
  'United Kingdom': '101165590',
  Israel: '101620260',
  India: '102713980',
  France: '105015875',
  Germany: '101282230',
  Italy: '103350119',
  Spain: '105646813',
  Netherlands: '102890719',
  Belgium: '100565514',
  Switzerland: '106693272',
  Sweden: '105117694',
  Canada: '101174742',
  Australia: '101452733',
  Singapore: '102454443',
  China: '102890883',
  Japan: '101355337',
  Brazil: '106057199',
  Mexico: '103323778',
  'South Korea': '105149562',
  'United Arab Emirates': '104305776',
  // Metros (only confirmed ids until the miner runs)
  London: '102257491'
}
