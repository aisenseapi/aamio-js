/*
 * The owner's rules for taking a file offer without being asked (receive --accept-if).
 *
 * A rule is the owner's consent, written on the command line before anything arrives. It names the file, or its
 * SHA-256, and may bound its size: name=rapport-*.txt,max-bytes=4096 or sha256=<64 hex>. Every condition in a rule must
 * hold, and any one rule may accept. An offer no rule fits is declined, never taken. Without rules the owner is asked on
 * the terminal. The same as aamio-python's aamio_files.accept_rules, in the same words.
 */
export const LIMIT = 16 * 1024;
const WILD = "*?";
const ALNUM = /^[\p{L}\p{N}]$/u;

/** One rule from its text, or an Error saying what is wrong with it. */
export function parseRule(text, limit = LIMIT) {
  const rule = {};
  for (const part of text.split(",")) {
    const at = part.indexOf("=");
    const [key, value] = at < 0 ? [part, ""] : [part.slice(0, at), part.slice(at + 1)];
    if (at < 0 || !["name", "max-bytes", "sha256"].includes(key) || Object.hasOwn(rule, key) || !value) {
      throw new Error(`«${text}» er ikke en regel. Skriv name=…, max-bytes=… og sha256=…, skilt med komma, hver høyst én gang.`);
    }
    if (key === "max-bytes") {
      const digits = limit === LIMIT ? /^[0-9]{1,5}$/ : /^[0-9]{1,8}$/;
      if (!digits.test(value) || Number(value) > limit) throw new Error(`max-bytes er et heltall fra 0 til ${limit}.`);
      rule[key] = Number(value);
    } else if (key === "sha256") {
      if (!/^[0-9a-fA-F]{64}$/.test(value)) throw new Error("sha256 er 64 heksadesimale tegn.");
      rule[key] = value.toLowerCase();
    } else {
      // The characters a file name may have here, and * and ?: no [, /, \ or anything else a pattern would read as
      // more than a name.
      const chars = [...value];
      if (chars.length > 96 || !chars.every((c) => ALNUM.test(c) || (" ._-" + WILD).includes(c)) || chars.every((c) => WILD.includes(c))) {
        throw new Error("name er et filnavn, eller et mønster med * og ?, med minst ett vanlig tegn og uten skråstrek.");
      }
      rule[key] = value;
    }
  }
  if (!Object.hasOwn(rule, "name") && !Object.hasOwn(rule, "sha256")) {
    throw new Error(`«${text}» må ha name eller sha256, så en regel aldri godtar hva som helst.`);
  }
  return rule;
}

export function parseRules(texts, limit = LIMIT) {
  return texts.map((text) => parseRule(text, limit));
}

/** Whether name matches the pattern of * and ?, case and all, as Python's fnmatch.fnmatchcase. */
export function matches(name, pattern) {
  // Only what a regular expression reads as more than itself is escaped: with the u flag an escaped - is an error.
  const source = [...pattern].map((c) => (c === "*" ? "[\\s\\S]*" : c === "?" ? "[\\s\\S]" : c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("");
  return new RegExp(`^${source}$`, "u").test(name);
}

/** Why the offer does not fit the rule, or null when it does. */
export function mismatch(rule, offer) {
  if (Object.hasOwn(rule, "name") && !matches(offer.name, rule.name)) return `navnet ${offer.name} passer ikke med ${rule.name}`;
  if (Object.hasOwn(rule, "max-bytes") && offer.size > rule["max-bytes"]) return `${offer.size} byte er mer enn ${rule["max-bytes"]}`;
  if (Object.hasOwn(rule, "sha256") && offer.sha256 !== rule.sha256) return "SHA-256 er en annen enn regelen sier";
  return null;
}

/** [accepted, why] for an offer the add-on has already checked with inspect. */
export function decide(rules, offer) {
  const reasons = [];
  for (const [index, rule] of rules.entries()) {
    const why = mismatch(rule, offer);
    if (why === null) return [true, `regel ${index + 1} passet`];
    reasons.push(`regel ${index + 1}: ${why}`);
  }
  return [false, "ingen regel passet (" + reasons.join("; ") + ")"];
}
