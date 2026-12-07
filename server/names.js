/**
 * names.js — builds the answer pool and valid employee guesses from the
 * `employees` table. Both exports are mutated in place so existing references
 * stay valid after a roster refresh.
 */

const EMPLOYEE_MAP = {};
const ACTIVE_EMPLOYEE_FIRST_NAMES = new Set();

// Slack's exported Gravatar URLs can return a generic Slack avatar via their
// `d=` fallback. Ask Gravatar itself whether a real photo exists instead.
async function hasAnswerAvatar(avatarUrl, fetchAvatar = fetch) {
  if (!avatarUrl) return false;

  let url;
  try {
    url = new URL(avatarUrl);
  } catch {
    return false;
  }

  if (!/^(?:secure\.)?gravatar\.com$/.test(url.hostname) || !url.pathname.startsWith("/avatar/")) {
    return true;
  }

  url.searchParams.set("d", "404");
  try {
    const response = await fetchAvatar(url, { method: "HEAD", signal: AbortSignal.timeout(5000) });
    if (response.status === 200) return true;
    if (response.status !== 404) console.warn(`names.js: Gravatar check returned ${response.status}`);
  } catch (error) {
    console.warn("names.js: Gravatar check failed:", error.message);
  }
  // A failed check must not let a fallback image become an answer.
  return false;
}

async function loadEmployeeMap(pool, fetchAvatar = fetch) {
  let rows = [];
  try {
    ({ rows } = await pool.query(
      "SELECT * FROM employees WHERE active = true ORDER BY name"
    ));
  } catch (e) {
    console.warn("names.js: could not load employees from DB:", e.message);
  }

  const avatarEligibility = await Promise.all(rows.map(row => hasAnswerAvatar(row.avatar_url, fetchAvatar)));

  for (const key of Object.keys(EMPLOYEE_MAP)) delete EMPLOYEE_MAP[key];
  ACTIVE_EMPLOYEE_FIRST_NAMES.clear();

  for (const [index, row] of rows.entries()) {
    const name = (row.name || row.rippling_name || "").trim();
    if (!name) continue;
    const firstName = name.split(" ")[0].toUpperCase();
    ACTIVE_EMPLOYEE_FIRST_NAMES.add(firstName);

    // Employees without real avatars are valid guesses but cannot be answers.
    if (!avatarEligibility[index]) continue;

    if (!EMPLOYEE_MAP[firstName]) EMPLOYEE_MAP[firstName] = [];
    EMPLOYEE_MAP[firstName].push({
      fullName: name,
      title: row.title || "",
      department: row.department || "",
      slackTitle: row.slack_title || "",
      avatarUrl: row.avatar_url || "",
      email: row.email || "",
      tenureMonths: row.tenure_months ?? null,
    });
  }

  return EMPLOYEE_MAP;
}

module.exports = { EMPLOYEE_MAP, ACTIVE_EMPLOYEE_FIRST_NAMES, loadEmployeeMap, hasAnswerAvatar };
