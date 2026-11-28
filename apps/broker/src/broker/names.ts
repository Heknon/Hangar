import { randomBytes, randomInt } from "node:crypto";

/** Short, plain words that read well together and mean nothing about the environment. */
const ADJECTIVES = [
  "amber", "bold", "brave", "brisk", "calm", "clever", "crisp", "dapper", "eager", "fancy", "fleet", "gentle", "glad", "golden",
  "grand", "happy", "hardy", "jolly", "keen", "kind", "lively", "lucky", "mellow", "merry", "mighty", "nimble", "noble", "plucky",
  "polite", "proud", "quick", "quiet", "rapid", "ready", "rosy", "rustic", "silver", "smart", "snappy", "spry", "steady", "sunny",
  "swift", "tidy", "trusty", "upbeat", "vivid", "warm", "witty", "zesty",
] as const;
const ANIMALS = [
  "badger", "beaver", "bison", "crane", "dingo", "dolphin", "eagle", "falcon", "ferret", "finch", "fox", "gecko", "heron", "ibis",
  "jackal", "koala", "lemur", "lynx", "marten", "moose", "newt", "ocelot", "orca", "osprey", "otter", "owl", "panda", "pelican",
  "puffin", "quail", "rabbit", "raven", "robin", "salmon", "seal", "shrew", "sparrow", "stoat", "swan", "tapir", "tern", "thrush",
  "toucan", "turtle", "walrus", "weasel", "wombat", "wren", "yak", "zebra",
] as const;

/** A name like `brisk-otter`; after a few taken ones, with a short suffix (`brisk-otter-3f`). */
export function generatedName(attempt = 0): string {
  const base = `${ADJECTIVES[randomInt(ADJECTIVES.length)]}-${ANIMALS[randomInt(ANIMALS.length)]}`;
  return attempt < 8 ? base : `${base}-${randomBytes(2).toString("hex")}`;
}

/** A generated name the owner does not have yet. */
export async function freeName(taken: (name: string) => Promise<boolean>): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const name = generatedName(attempt);
    if (!(await taken(name))) return name;
  }
}
