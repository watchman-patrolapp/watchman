const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LONG = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function pad(value, width = 2) {
  return String(value).padStart(width, "0");
}

/**
 * Formats `date` with a small subset of the date-fns `format` pattern
 * language (the tokens this app used): yyyy/yy, MMMM/MMM/MM/M,
 * dd/d, HH/H, hh/h, mm/m, ss/s, a, plus quoted literals ('...' / '').
 * Uses the viewer's local calendar, like date-fns `format` did.
 * Throws RangeError for an invalid date so callers can fall back.
 */
export function formatDatePattern(date, pattern) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) {
    throw new RangeError("Invalid time value");
  }
  const hours24 = d.getHours();
  const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;
  const tokens = [
    ["yyyy", String(d.getFullYear()).padStart(4, "0")],
    ["MMMM", MONTHS_LONG[d.getMonth()]],
    ["MMM", MONTHS_SHORT[d.getMonth()]],
    ["yy", pad(d.getFullYear() % 100)],
    ["MM", pad(d.getMonth() + 1)],
    ["dd", pad(d.getDate())],
    ["HH", pad(hours24)],
    ["hh", pad(hours12)],
    ["mm", pad(d.getMinutes())],
    ["ss", pad(d.getSeconds())],
    ["M", String(d.getMonth() + 1)],
    ["d", String(d.getDate())],
    ["H", String(hours24)],
    ["h", String(hours12)],
    ["m", String(d.getMinutes())],
    ["s", String(d.getSeconds())],
    ["a", hours24 < 12 ? "AM" : "PM"],
  ];

  let result = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "'") {
      if (pattern[i + 1] === "'") {
        result += "'";
        i += 2;
        continue;
      }
      let literal = "";
      let j = i + 1;
      let closed = false;
      while (j < pattern.length) {
        if (pattern[j] === "'") {
          if (pattern[j + 1] === "'") {
            literal += "'";
            j += 2;
            continue;
          }
          closed = true;
          break;
        }
        literal += pattern[j];
        j += 1;
      }
      if (!closed) throw new RangeError(`Unterminated quoted literal in pattern: ${pattern}`);
      result += literal;
      i = j + 1;
      continue;
    }
    const match = tokens.find(([token]) => pattern.startsWith(token, i));
    if (match && /[a-zA-Z]/.test(ch)) {
      result += match[1];
      i += match[0].length;
      continue;
    }
    result += ch;
    i += 1;
  }
  return result;
}

/** Whole calendar months from `earlier` to `later` (both Dates, earlier <= later). */
function calendarMonthsBetween(earlier, later) {
  let months = (later.getFullYear() - earlier.getFullYear()) * 12 + (later.getMonth() - earlier.getMonth());
  const timeOfDay = (d) => d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
  if (
    later.getDate() < earlier.getDate() ||
    (later.getDate() === earlier.getDate() && timeOfDay(later) < timeOfDay(earlier))
  ) {
    months -= 1;
  }
  return Math.max(0, months);
}

/**
 * English relative distance matching date-fns v4 `formatDistanceToNow`
 * phrasing for the buckets this app renders ("x ago" for past dates,
 * "in x" for future dates when `addSuffix` is set).
 * `now` defaults to the current time; pass it in tests for determinism.
 */
export function formatDistanceToNow(date, { addSuffix = true, now = new Date() } = {}) {
  const d = date instanceof Date ? date : new Date(date);
  const base = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(d.getTime()) || Number.isNaN(base.getTime())) {
    throw new RangeError("Invalid time value");
  }
  const diffMs = d.getTime() - base.getTime();
  const absMs = Math.abs(diffMs);
  const seconds = Math.round(absMs / 1000);
  const minutes = Math.round(absMs / 60000);
  const hours = Math.round(absMs / 3600000);
  const days = Math.round(absMs / 86400000);

  let phrase;
  if (seconds < 30) {
    phrase = "less than a minute";
  } else if (minutes < 2) {
    phrase = "1 minute";
  } else if (minutes < 45) {
    phrase = `${minutes} minutes`;
  } else if (minutes < 90) {
    phrase = "about 1 hour";
  } else if (hours < 24) {
    phrase = `about ${hours} hours`;
  } else if (hours < 42) {
    phrase = "1 day";
  } else if (days < 30) {
    phrase = `${days} days`;
  } else if (days < 45) {
    phrase = "about 1 month";
  } else if (days < 60) {
    phrase = "about 2 months";
  } else if (days < 365) {
    phrase = `${Math.round(days / 30)} months`;
  } else {
    const earlier = diffMs < 0 ? d : base;
    const later = diffMs < 0 ? base : d;
    const months = calendarMonthsBetween(earlier, later);
    const years = Math.floor(months / 12);
    const remainingMonths = months % 12;
    if (remainingMonths < 3) {
      phrase = `about ${years} ${years === 1 ? "year" : "years"}`;
    } else if (remainingMonths < 9) {
      phrase = `over ${years} ${years === 1 ? "year" : "years"}`;
    } else {
      phrase = `almost ${years + 1} years`;
    }
  }

  if (!addSuffix) return phrase;
  return diffMs < 0 ? `${phrase} ago` : `in ${phrase}`;
}
