import {
  CommsHubApiError,
  type CommsHubClient,
  type ContractorChange,
  type ContractorGrant,
  type ContractorPerson,
  type ContractorThreadOption,
  type CreateContractorRequest,
  type ListContractorsResponse,
  type UpdateContractorGrantsRequest,
  type UpdateContractorRequest,
} from "@comms-hub/contracts";

export type PeopleAccessClient = Partial<
  Pick<
    CommsHubClient,
    "listContractors" | "createContractor" | "updateContractor" | "removeContractor" | "updateContractorGrants"
  >
>;

export interface PeopleAccessSnapshot {
  readonly enabled: boolean;
  readonly pageUrl: string | null;
  readonly people: readonly ContractorPerson[];
  /** Every shared conversation, by id. */
  readonly threads: ReadonlyMap<string, ContractorThreadOption>;
  readonly changes: readonly ContractorChange[];
  readonly loading: boolean;
  readonly error: Error | null;
}

interface PendingChange {
  readonly personId: string;
  readonly update?: UpdateContractorRequest;
  readonly grants?: { readonly set?: readonly ContractorGrant[]; readonly remove?: readonly string[] };
}

const OFF: ListContractorsResponse = { enabled: false, pageUrl: null, people: [], threads: [], changes: [] };

function applyChange(person: ContractorPerson, change: PendingChange): ContractorPerson {
  if (change.personId !== person.id) return person;
  const { set = [], remove = [] } = change.grants ?? {};
  const added = new Map(set.map((grant) => [grant.threadId, grant]));
  const kept = person.grants
    .filter((grant) => !remove.includes(grant.threadId))
    .map((grant) => {
      const next = added.get(grant.threadId) ?? grant;
      added.delete(grant.threadId);
      return next;
    });
  return { ...person, ...change.update, grants: [...kept, ...added.values()] };
}

/**
 * Shows each change at once, on top of the hub's last answer. A change that fails is only taken off the top, so it
 * never undoes another one. Changes for one person are sent one after another, in the order they were made.
 */
export class PeopleAccessStore {
  private readonly client: PeopleAccessClient;
  private readonly listeners = new Set<() => void>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly learned = new Map<string, ContractorThreadOption>();
  private pending: readonly PendingChange[] = [];
  private server = OFF;
  private loading = true;
  private error: Error | null = null;
  private request = 0;
  private snapshot: PeopleAccessSnapshot;

  constructor(client: PeopleAccessClient) {
    this.client = client;
    this.snapshot = this.build();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.snapshot;

  refresh = async (): Promise<void> => {
    const request = ++this.request;
    try {
      const response = (await this.client.listContractors?.()) ?? OFF;
      if (request !== this.request) return;
      this.server = response;
      this.error = null;
    } catch (err) {
      if (request !== this.request) return;
      const missing = err instanceof CommsHubApiError && err.status === 404;
      if (missing) this.server = OFF;
      this.error = missing ? null : err instanceof Error ? err : new Error(String(err));
    }
    this.loading = false;
    this.emit();
  };

  create = async (req: CreateContractorRequest): Promise<ContractorPerson> => {
    if (!this.client.createContractor) throw new Error("This hub cannot add people");
    const { person } = await this.client.createContractor(req);
    this.answered(person.id, person);
    return person;
  };

  update = (personId: string, req: UpdateContractorRequest): Promise<void> =>
    this.save({ personId, update: req }, () => {
      if (!this.client.updateContractor) throw new Error("This hub cannot change people");
      return this.client.updateContractor(personId, req);
    });

  /** `options` describes the conversations in `set`, so that they can be shown before the hub answers. */
  updateGrants = (
    personId: string,
    req: UpdateContractorGrantsRequest,
    options: readonly ContractorThreadOption[] = [],
  ): Promise<void> => {
    for (const option of options) this.learned.set(option.id, option);
    // The hub fills in its own time for `now`. This is only what the list shows until then.
    const set = req.set?.map(({ threadId, visibleFrom }) =>
      ({ threadId, visibleFrom: visibleFrom === "now" ? Date.now() : visibleFrom }));
    return this.save({ personId, grants: { set, remove: req.remove } }, () => {
      if (!this.client.updateContractorGrants) throw new Error("This hub cannot change access");
      return this.client.updateContractorGrants(personId, req);
    });
  };

  remove = (personId: string): Promise<void> =>
    this.inOrder(personId, async () => {
      if (!this.client.removeContractor) throw new Error("This hub cannot remove people");
      await this.client.removeContractor(personId);
      this.answered(personId, null);
    });

  private async save(
    change: PendingChange, send: () => Promise<{ readonly person: ContractorPerson }>,
  ): Promise<void> {
    this.pending = [...this.pending, change];
    this.emit();
    let person: ContractorPerson | undefined;
    try {
      ({ person } = await this.inOrder(change.personId, async () => send()));
    } finally {
      this.pending = this.pending.filter((other) => other !== change);
      this.answered(change.personId, person);
    }
  }

  private inOrder<T>(personId: string, work: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(personId) ?? Promise.resolve()).then(work);
    this.queues.set(personId, run.catch(() => undefined));
    return run;
  }

  /** Takes over the hub's answer for one person. A list that was asked for earlier may be older, so it is dropped. */
  private answered(personId: string, person: ContractorPerson | null | undefined): void {
    this.request += 1;
    if (person !== undefined) {
      const known = this.server.people.some((other) => other.id === personId);
      const people = person === null
        ? this.server.people.filter((other) => other.id !== personId)
        : known
          ? this.server.people.map((other) => (other.id === personId ? person : other))
          : [...this.server.people, person];
      this.server = { ...this.server, people };
    }
    this.emit();
    if (this.pending.length === 0) void this.refresh();
  }

  private build(): PeopleAccessSnapshot {
    const { enabled, pageUrl, people, threads, changes } = this.server;
    return {
      enabled,
      pageUrl,
      people: people.map((person) => this.pending.reduce(applyChange, person)),
      threads: new Map([...this.learned, ...threads.map((thread) => [thread.id, thread] as const)]),
      changes,
      loading: this.loading,
      error: this.error,
    };
  }

  private emit(): void {
    this.snapshot = this.build();
    for (const listener of this.listeners) listener();
  }
}
