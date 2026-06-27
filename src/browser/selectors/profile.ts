/**
 * Centralized, language-neutral profile selectors. LinkedIn's profile UI uses
 * `data-view-name` anchors that survive redesigns and localization far better
 * than CSS classes or visible text (the UI may be in any language). Never anchor
 * profile extraction on visible text — see ARCHITECTURE.md §5.
 */
export const profileSelectors = {
  topCard: '[data-view-name="profile-top-card"]',
  aboutCard: '[data-view-name="profile-card-about"]',
  // Experience/education are whole-card reads: LinkedIn no longer wraps each row
  // in a stable per-entity element (the old `profile-component-entity` anchor is
  // gone), so we read each card's flat innerText and segment it in the parser.
  experienceCard: '[data-view-name="profile-card-experience"]',
  educationCard: '[data-view-name="profile-card-education"]',
  // The dedicated `/details/education/` page's list. Education is not in the raw
  // RSC bytes, so the full history is read from this rendered page. The page's
  // `data-view-name` wrappers only hold the sticky header; the entries live in the
  // first `<section>` of `<main>` (semantic HTML — see ARCHITECTURE.md §2.2),
  // scoped cleanly above the "people also viewed" sidebar.
  educationDetailsView: 'main section'
} as const
