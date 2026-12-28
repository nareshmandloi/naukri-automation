import { firstMatch, capture } from './naukri.js';

const ORIGIN = 'https://www.naukri.com';

// Candidate selectors, most specific first, because Naukri A/B-tests markup.
const SELECTORS = {
  card: ['.srp-jobtuple-wrapper', 'article.jobTuple', '.cust-job-tuple'],
  // Not 'span:text-is("Applied")': the newer job page keeps a hidden "Applied"
  // label inside every Quick apply button, so that matched unapplied jobs too.
  // quickApplyState() reads that button instead.
  alreadyApplied: ['#already-applied', 'button:text-is("Applied")'],
  external: ['#company-site-button', 'button:has-text("Apply on company site")'],
  apply: ['#apply-button', 'button:text-is("Apply")', 'button:text-is("I am interested")'],
  // Employer questionnaires open in a chat-style drawer. They are answered
  // from candidate.json + the resume (src/questions.js) when possible;
  // otherwise the job is left unsubmitted for a manual apply.
  questionnaire: [
    '[class*="chatbot_Drawer"]',
    '[class*="chatbot_MessageContainer"]',
    '.chatbot_DrawerContentWrapper',
  ],
};

/** Builds a Naukri search URL limited to jobs posted in the last day. */
export function searchUrl(keyword, { experience, locations } = {}) {
  const slug = keyword
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const url = new URL(`${ORIGIN}/${slug}-jobs`);
  url.searchParams.set('k', keyword);
  if (locations) url.searchParams.set('l', locations);
  if (experience != null) url.searchParams.set('experience', String(experience));
  url.searchParams.set('jobAge', '1');
  return url.toString();
}

function absolute(href) {
  if (!href) return null;
  return href.startsWith('http') ? href : `${ORIGIN}${href.startsWith('/') ? '' : '/'}${href}`;
}

/** Maps the search API's JSON (which the results page fetches itself) to jobs. */
function parseSearchApi(json) {
  const details = json?.jobDetails;
  if (!Array.isArray(details)) return [];
  return details
    .map((j) => ({
      id: String(j.jobId ?? ''),
      title: j.title ?? '',
      company: j.companyName ?? '',
      url: absolute(j.jdURL),
      tags: String(j.tagsAndSkills ?? '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
      experience:
        j.placeholders?.find((p) => p.type === 'experience')?.label ?? j.experienceText ?? '',
    }))
    .filter((j) => j.id && j.url);
}

/** Fallback when the API response was not observed: read the result cards. */
async function scrapeCards(page) {
  return page.evaluate((cardSelectors) => {
    const cards = document.querySelectorAll(cardSelectors.join(','));
    return [...cards]
      .map((card) => {
        const link = card.querySelector('a.title');
        return {
          id: card.getAttribute('data-job-id') || link?.href || '',
          title: link?.textContent?.trim() ?? '',
          company: card.querySelector('.comp-name, a.subTitle')?.textContent?.trim() ?? '',
          url: link?.href ?? null,
          tags: [...card.querySelectorAll('ul.tags-gt li, ul.tags li')].map((li) =>
            li.textContent.trim(),
          ),
          experience:
            card.querySelector('.expwdth, .exp-wrap, li.experience, .exp')?.textContent?.trim() ??
            '',
        };
      })
      .filter((j) => j.url);
  }, SELECTORS.card);
}

async function waitFor(page, condition, timeout) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (condition()) return true;
    await page.waitForTimeout(250);
  }
  return condition();
}

/** Returns the jobs posted in the last day for one keyword. */
export async function searchJobs(page, keyword, options = {}) {
  const url = searchUrl(keyword, options);
  const maxPages = options.maxPages ?? 5;

  // The results page loads its listings from this endpoint, 20 at a time.
  // Reading those responses is far sturdier than scraping cards, and they
  // carry the full skill list where the cards show a truncated one.
  const pages = [];
  let total = null;
  const onResponse = async (r) => {
    if (!r.url().includes('/jobapi/v3/search') || !r.ok()) return;
    const json = await r.json().catch(() => null);
    if (!json) return;
    total = json.noOfJobs ?? total;
    pages.push(parseSearchApi(json));
  };
  page.on('response', onResponse);

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await waitFor(page, () => pages.length > 0, 30000);

    // Later pages load as the list is scrolled; the old numbered page URLs
    // (…-jobs-2) now just return page 1 again.
    while (pages.length && pages.length < maxPages) {
      if (total != null && pages.flat().length >= total) break;
      const before = pages.length;
      await page.mouse.wheel(0, 5000);
      if (!(await waitFor(page, () => pages.length > before, 5000))) break;
    }
  } finally {
    page.off('response', onResponse);
  }

  let jobs = [...new Map(pages.flat().map((j) => [j.id, j])).values()];
  if (!jobs.length && (await firstMatch(page, SELECTORS.card, { timeout: 15000 }))) {
    jobs = await scrapeCards(page);
  }
  return jobs;
}

/**
 * Naukri's newer job page has a single "Quick apply" button holding two
 * stacked labels, "Quick apply" and "Applied". The one that applies is slid
 * into the button and the other sits clipped outside it, so both count as
 * visible to Playwright and text selectors cannot tell the states apart.
 * Returns 'apply' (and tags the button), 'applied', 'changing' mid-animation,
 * or null when the page has no such button.
 */
async function quickApplyState(page) {
  return page
    .evaluate(() => {
      const ownText = (el) =>
        [...el.childNodes]
          .filter((n) => n.nodeType === 3)
          .map((n) => n.textContent)
          .join('')
          .trim()
          .toLowerCase();
      for (const button of document.querySelectorAll('button')) {
        const box = button.getBoundingClientRect();
        if (!box.width || !box.height) continue;
        const spans = [...button.querySelectorAll('span')];
        const quick = spans.find((s) => ownText(s) === 'quick apply');
        const applied = spans.find((s) => ownText(s) === 'applied');
        if (!quick || !applied) continue;
        const inButton = (s) => {
          const r = s.getBoundingClientRect();
          return r.height > 0 && r.top >= box.top - 2 && r.bottom <= box.bottom + 2;
        };
        if (inButton(applied) && !inButton(quick)) return 'applied';
        if (inButton(quick) && !inButton(applied) && !button.disabled) {
          button.setAttribute('data-naukri-bot', 'quick-apply');
          return 'apply';
        }
        return 'changing';
      }
      return null;
    })
    .catch(() => null);
}

async function visible(page, candidates) {
  for (const selector of candidates) {
    const locator = page.locator(selector).first();
    if (await locator.isVisible().catch(() => false)) return locator;
  }
  return null;
}

async function bodyText(page) {
  return (await page.locator('body').innerText().catch(() => '')).toLowerCase();
}

/**
 * Opens a job and applies if Naukri allows a one-click apply. Returns one of:
 *   applied | applied+answers | already-applied | external | needs-answers |
 *   quota | dry-run | unknown
 */
export async function applyToJob(page, job, { dryRun, artifactDir, label, answerQuestions, onUnanswered }) {
  await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 60000 });

  // Wait until the page settles into one of the states we understand.
  const deadline = Date.now() + 25000;
  let applyButton = null;
  while (Date.now() < deadline) {
    if (await visible(page, SELECTORS.alreadyApplied)) return 'already-applied';
    if (await visible(page, SELECTORS.external)) return 'external';
    const quick = await quickApplyState(page);
    if (quick === 'applied') return 'already-applied';
    if (quick === 'apply') {
      applyButton = page.locator('button[data-naukri-bot="quick-apply"]').first();
      break;
    }
    applyButton = await visible(page, SELECTORS.apply);
    if (applyButton) break;
    await page.waitForTimeout(500);
  }
  if (!applyButton) {
    await capture(page, `job-${label}-no-apply-button`, artifactDir);
    return 'unknown';
  }

  if (dryRun) return 'dry-run';

  const jobPath = new URL(page.url()).pathname;
  await applyButton.click();

  let outcomeDeadline = Date.now() + 25000;
  let answeredQuestions = false;
  while (Date.now() < outcomeDeadline) {
    if (/saveapply|apply-confirmation|myapply/i.test(page.url())) {
      return answeredQuestions ? 'applied+answers' : 'applied';
    }
    if (
      (await visible(page, SELECTORS.alreadyApplied)) ||
      (await quickApplyState(page)) === 'applied'
    ) {
      return answeredQuestions ? 'applied+answers' : 'applied';
    }
    if (await visible(page, SELECTORS.questionnaire)) {
      if (!answerQuestions) return 'needs-answers';
      const result = await answerQuestions(page, label);
      if (result.status !== 'done') {
        onUnanswered?.(result.question, result.status);
        return 'needs-answers';
      }
      answeredQuestions = true;
      // The drawer closed; give Naukri time to confirm the application.
      outcomeDeadline = Date.now() + 25000;
      continue;
    }

    const text = await bodyText(page);
    if (text.includes('successfully applied') || text.includes('applied successfully')) {
      return answeredQuestions ? 'applied+answers' : 'applied';
    }
    if (text.includes('daily quota') || text.includes('reached the maximum')) return 'quota';
    // Newer pages move on to a "Similar opportunities" list once a
    // questionnaire is submitted, with no confirmation message to read.
    if (new URL(page.url()).pathname !== jobPath) break;
    await page.waitForTimeout(500);
  }

  // No confirmation seen: reopen the job, whose button reads "Applied" once
  // Naukri has the application.
  if (await appliedOnJobPage(page, job.url)) {
    return answeredQuestions ? 'applied+answers' : 'applied';
  }
  await capture(page, `job-${label}-unconfirmed`, artifactDir);
  return 'unknown';
}

async function appliedOnJobPage(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => null);
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await visible(page, SELECTORS.alreadyApplied)) return true;
    const quick = await quickApplyState(page);
    if (quick === 'applied') return true;
    if (quick === 'apply' || (await visible(page, SELECTORS.apply))) return false;
    await page.waitForTimeout(500);
  }
  return false;
}
