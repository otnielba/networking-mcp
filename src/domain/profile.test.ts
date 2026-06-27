import { describe, it, expect } from 'vitest'
import {
  parseProfile,
  parseExperience,
  parseEducation,
  parseDateRange,
  segmentEntities,
  deriveSlug,
  canonicalProfileUrl,
  cleanText,
  degreeFromTopCard,
  type RawProfile
} from './profile'

describe('degreeFromTopCard', () => {
  it('reads a bare ordinal badge', () => {
    expect(degreeFromTopCard(['1st'])).toBe(1)
    expect(degreeFromTopCard(['2nd'])).toBe(2)
    expect(degreeFromTopCard(['3rd'])).toBe(3)
  })
  it('reads a bulleted badge among other lines', () => {
    expect(degreeFromTopCard(['Engineer at Acme', '· 1st', 'Tel Aviv, Israel'])).toBe(1)
  })
  it('is undefined when no badge is present (self / out-of-network / localized)', () => {
    expect(degreeFromTopCard(['VP Engineering', 'San Francisco'])).toBeUndefined()
  })
  it('does not mistake a number inside a long headline for a degree', () => {
    expect(degreeFromTopCard(['Top 1st place hackathon winner and serial founder builder'])).toBeUndefined()
  })
})

// Real captured experience/education card text (Hebrew UI), bidi marks intact —
// from a live get_profile inspection. Exercises localized section titles, the
// "present" token "נוכחי", the "…see more" expander (… עוד), companies with and
// without a "· Full-time" suffix, and a trailing skills line.
const REAL_EXPERIENCE_CARD = [
  'ניסיון',
  'VP Data',
  '‏Entrée Capital‏ · ‏Full-time‏',
  '‏ספט׳ 2023‏ - נוכחי · ‏2‏ ‏שנתיים‏ ‏10‏ ‏חודשים‏',
  'Tel Aviv-Yafo, Tel Aviv District, Israel',
  'Data Strategy Consultant',
  '‏Insightful‏ · ‏Full-time‏',
  '‏יולי 2022‏ - ‏ספט׳ 2023‏ · ‏1‏ ‏שנה‏ ‏3‏ ‏חודשים‏',
  'Tel Aviv District, Israel',
  'Providing CDO services to leading startups in Israel',
  '‏CDO‏, ‏Data Architecture‏ ועוד ‏2‏ ‏כישורים‏',
  'Partner, CDO',
  'TASC Consulting & Capital',
  '‏יולי 2019‏ - ‏יולי 2022‏ · ‏3‏ ‏שנים‏ ‏1‏ ‏חודש‏',
  'Tel Aviv District, Israel',
  'Founded the Data Strategy department at TASC.',
  '… עוד'
]

const REAL_EDUCATION_CARD = [
  'השכלה',
  'Reichman University',
  '‏B.Sc.‏, ‏Computer Science‏',
  '‏2009‏ – ‏2011‏'
]

// Real captured experience card with GROUPED multi-role companies (Jeff Weiner,
// Hebrew UI): "Next Play Ventures" (company + total tenure + location, then two
// roles) and "LinkedIn" (company + tenure, then two roles, no location), plus
// ungrouped entries in between, a "… עוד" expander, and a trailing "+2" marker.
const REAL_GROUPED_CARD = [
  'ניסיון',
  'Next Play Ventures',
  '‏‏17‏ שנים‏ ו-‏10‏ חודשים‏',
  'San Francisco Bay Area',
  'Founding Partner',
  '‏יולי 2020‏ - נוכחי · ‏6‏ ‏שנים‏',
  'Our mission is to coach and invest in entrepreneurial leaders.',
  '… עוד',
  'Investor/Advisor',
  '‏ספט׳ 2008‏ - ‏יוני 2020‏ · ‏11‏ ‏שנים‏ ‏10‏ ‏חודשים‏',
  'Investments include Figma, Notion, Brex, Scale.',
  'Founding LP, Investment Committee',
  'Westbound Equity Partners',
  '‏אוק׳ 2019‏ - נוכחי · ‏6‏ ‏שנים‏ ‏9‏ ‏חודשים‏',
  'San Francisco Bay Area',
  'Advisor and member of the investment committee.',
  '… עוד',
  'LinkedIn',
  '‏‏17‏ שנים‏ ו-‏5‏ חודשים‏',
  'Executive Chairman',
  '‏יולי 2020‏ - ‏אפר׳ 2026‏ · ‏5‏ ‏שנים‏ ‏10‏ ‏חודשים‏',
  'Help LinkedIn realize its vision.',
  'CEO',
  '‏דצמ׳ 2008‏ - ‏יוני 2020‏ · ‏11‏ ‏שנים‏ ‏7‏ ‏חודשים‏',
  'Grew membership from 33M to 690M.',
  '‏+‏2‏'
]

// Real captured data from a live (Hebrew-UI, RTL) profile — exercises bidi
// stripping, localized section title, and the trailing "see more" expander.
const REAL: RawProfile = {
  url: 'https://www.linkedin.com/in/otnielbenamara/',
  topCardLines: ['‏Otniel Ben Amara‏', 'VP Data @ Entrée Capital', 'Israel', '·', '‏⁦⁩פרטי קשר⁦⁩'],
  aboutLines: [
    'על אודות',
    'I ❤︎data.',
    'A seasoned data executive with a strong technical background.',
    'My versatile experience includes devising data strategies.',
    '… עוד'
  ]
}

describe('cleanText', () => {
  it('strips bidi control marks', () => {
    expect(cleanText('‏Otniel Ben Amara‏')).toBe('Otniel Ben Amara')
  })
})

describe('canonicalProfileUrl', () => {
  it('strips query/hash and trailing slash to one stable url', () => {
    expect(canonicalProfileUrl('https://www.linkedin.com/in/williamhgates/?isSelfProfile=true')).toBe(
      'https://www.linkedin.com/in/williamhgates/'
    )
    expect(canonicalProfileUrl('https://www.linkedin.com/in/williamhgates')).toBe(
      'https://www.linkedin.com/in/williamhgates/'
    )
    expect(canonicalProfileUrl('/in/williamhgates/#exp')).toBe('https://www.linkedin.com/in/williamhgates/')
  })
  it('falls back to a trimmed url when not an /in/ profile', () => {
    expect(canonicalProfileUrl('https://www.linkedin.com/company/acme/?x=1')).toBe(
      'https://www.linkedin.com/company/acme'
    )
  })
})

describe('deriveSlug', () => {
  it('pulls the vanity slug out of a profile URL', () => {
    expect(deriveSlug('https://www.linkedin.com/in/otnielbenamara/')).toBe('otnielbenamara')
  })
  it('returns undefined when there is no /in/ segment', () => {
    expect(deriveSlug('https://www.linkedin.com/feed/')).toBeUndefined()
  })
})

describe('parseDateRange', () => {
  it('parses month + year start with a Present end (ongoing)', () => {
    const r = parseDateRange('Jan 2020 - Present · 4 yrs 6 mos')
    expect(r.start).toEqual({ year: 2020, month: 1 })
    expect(r.end).toBeNull()
    expect(r.isCurrent).toBe(true)
  })

  it('parses a year-only start and end', () => {
    const r = parseDateRange('2016 - 2018')
    expect(r.start).toEqual({ year: 2016 })
    expect(r.end).toEqual({ year: 2018 })
    expect(r.isCurrent).toBe(false)
  })

  it('parses month + year on both ends', () => {
    const r = parseDateRange('May 2019 - Jun 2021')
    expect(r.start).toEqual({ year: 2019, month: 5 })
    expect(r.end).toEqual({ year: 2021, month: 6 })
  })

  it('treats a localized "present" end token (no parseable date) as ongoing', () => {
    // Real Hebrew shape: "Sep 2023 - <present> · 2 yrs 10 mos".
    const r = parseDateRange('‏ספט׳ 2023‏ - נוכחי · ‏2‏ ‏שנתיים‏ ‏10‏ ‏חודשים‏')
    expect(r.start).toEqual({ year: 2023 })
    expect(r.end).toBeNull()
    expect(r.isCurrent).toBe(true)
  })

  it('parses an en-dash year range with bidi marks', () => {
    const r = parseDateRange('‏2009‏ – ‏2011‏')
    expect(r.start).toEqual({ year: 2009 })
    expect(r.end).toEqual({ year: 2011 })
    expect(r.isCurrent).toBe(false)
  })

  it('keeps the raw text for fallback', () => {
    expect(parseDateRange('2016 - 2018').raw).toBe('2016 - 2018')
  })
})

describe('segmentEntities', () => {
  it('segments a real experience card into one group per role', () => {
    const groups = segmentEntities(REAL_EXPERIENCE_CARD)
    expect(groups).toHaveLength(3)
    // Each group leads with its title and contains exactly one date line.
    expect(groups[0][0]).toContain('VP Data')
    expect(groups[1][0]).toContain('Data Strategy Consultant')
    expect(groups[2][0]).toContain('Partner, CDO')
  })

  it('segments a real education card', () => {
    const groups = segmentEntities(REAL_EDUCATION_CARD)
    expect(groups).toHaveLength(1)
    expect(groups[0][0]).toContain('Reichman University')
  })

  it('segments a full /details/education/ list with multiple schools', () => {
    // The rendered education-details section: a section title then one
    // [school, "Degree, Field", dates] block per school. Proves full education
    // (more than the main-page preview) segments into one entry per school.
    const card = [
      'Education',
      'Stanford University',
      'Master of Science, Computer Science',
      '2014 – 2016',
      'Tel Aviv University',
      'B.Sc., Mathematics',
      '2009 – 2013'
    ]
    const edu = segmentEntities(card)
      .map(parseEducation)
      .filter((e): e is NonNullable<typeof e> => e !== null)
    expect(edu).toHaveLength(2)
    expect(edu[0]).toMatchObject({ school: { name: 'Stanford University' }, degree: 'Master of Science', fieldOfStudy: 'Computer Science' })
    expect(edu[1]).toMatchObject({ school: { name: 'Tel Aviv University' }, degree: 'B.Sc.', fieldOfStudy: 'Mathematics' })
  })

  it('does not treat a prose line with a hyphen and a 4-digit number as a date', () => {
    // Real bug: "Karma - a social network of 1500+ …" has " - " and "1500", but
    // 1500 is not a plausible year and the line is long prose → not a date anchor.
    const card = [
      'ניסיון',
      'Engineer in Residence',
      'Aleph VC',
      '‏פבר׳ 2015‏ - ‏ינו׳ 2017‏ · ‏2‏ ‏שנתיים‏',
      'Tel Aviv',
      "Founded Aleph's data platform.",
      'Leading the product and community teams of Karma - a social network of 1500+ Israeli entrepreneurs.'
    ]
    const groups = segmentEntities(card)
    expect(groups).toHaveLength(1)
    expect(groups[0][0]).toBe('Engineer in Residence')
    // The prose line stays inside the single entry, not split into a phantom one.
    expect(groups[0].join('\n')).toContain('1500+')
  })

  it('returns [] for an empty card', () => {
    expect(segmentEntities([])).toEqual([])
  })

  it('expands grouped multi-role companies into one entry per role', () => {
    const exp = segmentEntities(REAL_GROUPED_CARD)
      .map(parseExperience)
      .filter((e): e is NonNullable<typeof e> => e !== null)
    // 2 (Next Play) + 1 (Westbound) + 2 (LinkedIn) = 5 roles.
    expect(exp).toHaveLength(5)

    // Both grouped roles inherit the company from the group header.
    expect(exp[0]).toMatchObject({ title: 'Founding Partner', company: { name: 'Next Play Ventures' } })
    expect(exp[0].dateRange.isCurrent).toBe(true)
    expect(exp[0].location).toBe('San Francisco Bay Area') // group location
    expect(exp[1]).toMatchObject({ title: 'Investor/Advisor', company: { name: 'Next Play Ventures' } })
    expect(exp[1].dateRange.start).toEqual({ year: 2008 })

    // The ungrouped entry between groups keeps its own company.
    expect(exp[2]).toMatchObject({ title: 'Founding LP, Investment Committee', company: { name: 'Westbound Equity Partners' } })

    // The second group (no location line) splits into its two roles.
    expect(exp[3]).toMatchObject({ title: 'Executive Chairman', company: { name: 'LinkedIn' } })
    expect(exp[4]).toMatchObject({ title: 'CEO', company: { name: 'LinkedIn' } })
    // The duration tenure line never becomes a company or title.
    expect(exp.map((e) => e.title)).not.toContain('Next Play Ventures')
    expect(exp.map((e) => e.company.name)).not.toContain('LinkedIn 17')
  })
})

describe('parseExperience', () => {
  // Representative shape: LinkedIn doubles each visible line (aria-hidden twin).
  it('parses a single current role, collapsing doubled lines', () => {
    const e = parseExperience([
      'Senior Software Engineer',
      'Senior Software Engineer',
      'Google · Full-time',
      'Google · Full-time',
      'Jan 2020 - Present · 4 yrs',
      'Jan 2020 - Present · 4 yrs',
      'Mountain View, California, United States',
      'Mountain View, California, United States'
    ])
    expect(e).not.toBeNull()
    expect(e!.title).toBe('Senior Software Engineer')
    expect(e!.company.name).toBe('Google')
    expect(e!.employmentType).toBe('Full-time')
    expect(e!.dateRange.isCurrent).toBe(true)
    expect(e!.location).toBe('Mountain View, California, United States')
  })

  it('treats trailing prose as the description, not the location', () => {
    const e = parseExperience([
      'Founder',
      'Acme',
      '2018 - 2020',
      'Built the company from zero. Led product and engineering across the board.'
    ])
    expect(e!.location).toBeUndefined()
    expect(e!.description).toContain('Built the company')
  })

  it('returns null for empty input', () => {
    expect(parseExperience([])).toBeNull()
  })
})

describe('parseEducation', () => {
  it('splits degree and field of study', () => {
    const e = parseEducation([
      'Stanford University',
      'Stanford University',
      'Master of Science, Computer Science',
      'Master of Science, Computer Science',
      '2016 - 2018',
      '2016 - 2018'
    ])
    expect(e!.school.name).toBe('Stanford University')
    expect(e!.degree).toBe('Master of Science')
    expect(e!.fieldOfStudy).toBe('Computer Science')
    expect(e!.dateRange.start).toEqual({ year: 2016 })
  })

  it('handles a school with no degree/field line', () => {
    const e = parseEducation(['Tel Aviv University', '2010 - 2014'])
    expect(e!.school.name).toBe('Tel Aviv University')
    expect(e!.degree).toBeUndefined()
    expect(e!.dateRange.start).toEqual({ year: 2010 })
  })
})

describe('parseProfile', () => {
  const p = parseProfile(REAL)

  it('extracts name, headline, location from the top card', () => {
    expect(p.name).toBe('Otniel Ben Amara')
    expect(p.headline).toBe('VP Data @ Entrée Capital')
    expect(p.location).toBe('Israel')
  })

  it('derives the slug from the URL', () => {
    expect(p.slug).toBe('otnielbenamara')
  })

  it('builds the about text without the section title or the see-more expander', () => {
    expect(p.about).toContain('I ❤︎data.')
    expect(p.about).toContain('A seasoned data executive')
    expect(p.about).not.toContain('על אודות') // localized "About" title dropped
    expect(p.about).not.toContain('עוד') // trailing "…more" expander dropped
  })

  it('returns empty experience/education when no entities were captured', () => {
    expect(p.experience).toEqual([])
    expect(p.education).toEqual([])
  })

  it('populates experience/education end-to-end from real card text', () => {
    const full = parseProfile({
      ...REAL,
      experienceCardLines: REAL_EXPERIENCE_CARD,
      educationCardLines: REAL_EDUCATION_CARD
    })
    expect(full.experience).toHaveLength(3)
    expect(full.education).toHaveLength(1)

    // First role is the current one (ongoing) and drives currentCompany.
    const first = full.experience[0]
    expect(first.title).toBe('VP Data')
    expect(first.company.name).toBe('Entrée Capital')
    expect(first.employmentType).toBe('Full-time')
    expect(first.dateRange.isCurrent).toBe(true)
    expect(first.location).toBe('Tel Aviv-Yafo, Tel Aviv District, Israel')
    expect(full.currentCompany?.name).toBe('Entrée Capital')

    // A company line without a "· Full-time" suffix → name only, no type.
    const third = full.experience[2]
    expect(third.company.name).toBe('TASC Consulting & Capital')
    expect(third.employmentType).toBeUndefined()
    expect(third.description).not.toContain('עוד') // see-more expander stripped

    // Education: degree and field split on the comma.
    expect(full.education[0].school.name).toBe('Reichman University')
    expect(full.education[0].degree).toBe('B.Sc.')
    expect(full.education[0].fieldOfStudy).toBe('Computer Science')
  })

  it('handles a missing about section', () => {
    expect(parseProfile({ ...REAL, aboutLines: [] }).about).toBeUndefined()
  })

  it('treats a bare bullet as no location', () => {
    expect(parseProfile({ ...REAL, topCardLines: ['Name', 'Headline', '·'] }).location).toBeUndefined()
  })

  it('skips the connection-degree badge on other people’s profiles', () => {
    // Real shape from another profile: name, "· 3rd" degree, headline, location.
    const other = parseProfile({
      url: 'https://www.linkedin.com/in/williamhgates/',
      topCardLines: [
        '‏Bill Gates‏',
        '‏· שלישית',
        'Chair, Gates Foundation and Founder, Breakthrough Energy',
        'Seattle, Washington, United States',
        '·',
        'Gates Foundation'
      ],
      aboutLines: []
    })
    expect(other.name).toBe('Bill Gates')
    expect(other.headline).toBe('Chair, Gates Foundation and Founder, Breakthrough Energy')
    expect(other.location).toBe('Seattle, Washington, United States')
  })
})
