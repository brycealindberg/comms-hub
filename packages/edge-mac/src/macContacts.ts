import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EdgeSyncedContact } from "@comms-hub/contracts";

const DATABASE = "AddressBook-v22.abcddb";

function readSource(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    // Collect each kind independently so multiple numbers and addresses don't multiply rows.
    return db.prepare(`
      SELECT r.Z_PK AS pk, r.ZUNIQUEID AS uid, r.ZFIRSTNAME AS firstName,
             r.ZLASTNAME AS lastName, r.ZNICKNAME AS nickname, r.ZORGANIZATION AS org,
             h.phone, h.email
      FROM ZABCDRECORD r JOIN (
        SELECT ZOWNER, ZFULLNUMBER AS phone, NULL AS email FROM ZABCDPHONENUMBER
        UNION ALL
        SELECT ZOWNER, NULL, ZADDRESS FROM ZABCDEMAILADDRESS
      ) h ON h.ZOWNER = r.Z_PK
      ORDER BY r.Z_PK
    `).all();
  } finally {
    db.close();
  }
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function loadMacAddressBookContacts(
  addressBookRoot = join(homedir(), "Library", "Application Support", "AddressBook"),
): EdgeSyncedContact[] {
  const sources = [{ name: "root", directory: addressBookRoot }];
  const sourceRoot = join(addressBookRoot, "Sources");
  try {
    for (const name of readdirSync(sourceRoot).sort()) {
      sources.push({ name, directory: join(sourceRoot, name) });
    }
  } catch {
    // The local address book may be the only available source.
  }

  const contacts = new Map<string, { displayName: string; phones: Set<string>; emails: Set<string> }>();
  for (const source of sources) {
    let rows;
    try {
      rows = readSource(join(source.directory, DATABASE));
    } catch {
      // A locked, missing or inaccessible account must not block other sources.
      continue;
    }
    for (const row of rows) {
      const displayName = [clean(row.firstName), clean(row.lastName)].filter(Boolean).join(" ")
        || clean(row.nickname) || clean(row.org);
      const phone = clean(row.phone);
      const email = clean(row.email).toLowerCase();
      if (!displayName || (!phone && !email)) continue;
      const externalId = clean(row.uid) || `${source.name}:${row.pk}`;
      const contact = contacts.get(externalId) ?? { displayName, phones: new Set<string>(), emails: new Set<string>() };
      if (phone) contact.phones.add(phone);
      if (email) contact.emails.add(email);
      contacts.set(externalId, contact);
    }
  }

  return [...contacts.keys()].sort().map((externalId) => {
    const { displayName, phones, emails } = contacts.get(externalId)!;
    return { externalId, displayName, phones: [...phones].sort(), emails: [...emails].sort() };
  });
}

export function fingerprintEdgeContacts(contacts: readonly EdgeSyncedContact[]): string {
  return createHash("sha256").update(JSON.stringify(contacts)).digest("hex");
}
