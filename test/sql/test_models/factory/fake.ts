/**
 * Minimal faker replacement. @faker-js/faker v10 is ESM-only and the CommonJS
 * Jest suites cannot require it; the factories only need unique values.
 */
let counter = 0;

const nextId = () =>
  `${Date.now()}-${++counter}-${Math.random().toString(36).slice(2, 8)}`;

const pick = <T>(values: readonly T[]): T =>
  values[Math.floor(Math.random() * values.length)];

const WORDS = [
  "lorem",
  "ipsum",
  "dolor",
  "sit",
  "amet",
  "consectetur",
  "adipiscing",
  "elit",
];

export const faker = {
  person: {
    fullName: () => `User ${nextId()}`,
  },
  internet: {
    email: () => `user-${nextId()}@example.com`,
    password: () => `pass-${nextId()}`,
  },
  number: {
    int: ({ min, max }: { min: number; max: number }) =>
      Math.floor(Math.random() * (max - min + 1)) + min,
  },
  lorem: {
    sentence: () => `${pick(WORDS)} ${pick(WORDS)} ${pick(WORDS)}.`,
    paragraph: () =>
      Array.from(
        { length: 3 },
        () => `${pick(WORDS)} ${pick(WORDS)} ${pick(WORDS)}.`,
      ).join(" "),
  },
  date: {
    birthdate: () =>
      new Date(
        Date.UTC(
          1970 + Math.floor(Math.random() * 40),
          Math.floor(Math.random() * 12),
          1 + Math.floor(Math.random() * 28),
        ),
      ),
  },
  location: {
    city: () => pick(["Milan", "Rome", "Turin", "Naples", "Bologna"]),
    country: () => pick(["Italy", "France", "Germany", "Spain", "Portugal"]),
    state: () => pick(["Lombardy", "Lazio", "Piedmont", "Campania", "Emilia"]),
    street: () =>
      `${pick(["Via", "Corso", "Viale"])} ${pick(WORDS)} ${Math.floor(
        Math.random() * 100,
      )}`,
    zipCode: () => String(10000 + Math.floor(Math.random() * 90000)),
  },
};
