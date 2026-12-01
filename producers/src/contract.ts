/**
 * The one way a code list gets into codes.kanonak.org: a `CodeListDefinition`
 * (the plugin — how ONE list's sources become ONE list's entries) wrapped by
 * `CodeListProducer`, which implements the SDK's package-producer contract
 * (`IPackageProducer`) so the same plugin serves a batch projection from the
 * workflow and, if ever wanted, an on-demand origin behind `kanonak serve`.
 *
 * What the wrapper owns, so no plugin re-does it: fetching and digesting
 * every source, the package version, the `CodeList` provenance record,
 * resource naming, import
 * bookkeeping and the deterministic YAML dump (both via the SDK's
 * `PackageBuilder`), and parsing the result. The produced bytes are a pure
 * function of the source bytes.
 */
import { createHash } from 'node:crypto';
import {
  PackageBuilder,
  KanonakParser,
  compareVersions,
  formatVersion,
  parseVersionString,
  satisfiesVersionOperator,
  type ImportBook,
  type IPackageProducer,
  type ProduceResult,
  type VersionRange,
} from '@kanonak-protocol/sdk';
import type { Import, KanonakDocument, Version } from '@kanonak-protocol/types/document/models/types';

/** The publisher every code list is emitted under. */
export const PUBLISHER = 'codes.kanonak.org';
/** Where the vocabularies the lists are typed with live (core-rdf, code-lists, language-tag, ...). */
export const VOCABULARY_PUBLISHER = 'kanonak.org';

/**
 * The floor each list states for each vocabulary, as `kanonak upgrade` raises them. Every entry's type names its class
 * at the version its import states, so moving a floor to a new major of a vocabulary is a new major of each list that
 * imports it, its `major`, which `assertExtends` refuses to leave behind: `language-tags` moved to `language-tag` 2.x in
 * its 2.x (code-lists#5). A floor is read when a list's consumer is hashed (`stated-version-rule`), so one whose own closure can't be hashed makes every consumer of the
 * list unhashable: `provenance` 1.0.0 named a term `core-prose` 1.0.0 doesn't define (code-lists#2).
 */
export const VOCABULARY_FLOORS = {
  'code-lists': '1.3.0',
  'core-kanonak': '2.4.0',
  'core-owl': '2.4.0',
  'core-rdf': '1.2.0',
  'core-spdx': '2.2.0',
  currency: '1.2.0',
  'language-tag': '2.2.0',
  'media-type': '1.2.0',
  provenance: '1.2.0',
} as const satisfies Record<string, string>;

export type Vocabulary = keyof typeof VOCABULARY_FLOORS;

/** Import a vocabulary at its floor, and return its alias. */
export function importVocabulary(book: ImportBook, vocabulary: Vocabulary, alias: string): string {
  return book.ensure(VOCABULARY_PUBLISHER, vocabulary, VOCABULARY_FLOORS[vocabulary], alias);
}

/** One source of truth a list is read from. */
export interface SourceSpec {
  /** Short key the plugin and the runner's `--from <list>.<key>=<file>` use. */
  key: string;
  label: string;
  url: string;
  /** The source's own version marker, verbatim (`2026-09-17`, `3.29.0`). Throws if absent. */
  version(text: string): string;
  /** The day the source was published, `YYYY-MM-DD`. Throws if absent. */
  publishedOn(text: string): string;
}

/** The exact bytes read from a source, and where they came from. */
export interface SourceSnapshot {
  spec: SourceSpec;
  text: string;
  /** `sha256:<hex>` over the UTF-8 bytes — the same form the lock file uses. */
  digest: string;
}

/** Snapshots keyed by `SourceSpec.key`. */
export type Snapshots = Record<string, SourceSnapshot>;

/** What a plugin hands back for one projection. */
export interface Projection {
  /** Body resources, in source order, keyed by resource name. */
  body: Record<string, unknown>;
  /** `alias.Name` references to the classes the entries are instances of. */
  entryClasses: string[];
  entryCount: number;
  /** Extra header fields (a `comment` describing the list, for instance). */
  header?: Record<string, unknown>;
}

export interface ProjectContext {
  book: ImportBook;
  snapshots: Snapshots;
  /** The primary source's version marker. */
  sourceVersion: string;
}

/** The plugin: one per code list. */
export interface CodeListDefinition {
  /** The package name, and the list's name in the runner (`language-tags`). */
  name: string;
  label: string;
  /** The resource name of the `CodeList` record (`iana-language-subtag-registry`). */
  sourceName: string;
  sourceLabel: string;
  /**
   * The list's major, the first number of every version it makes. Raise it when the list imports a vocabulary at a new
   * major, since its entries' types then name that major's classes.
   */
  major: number;
  /** The sources, primary first: the package version derives from `sources[0]`. */
  sources: SourceSpec[];
  /**
   * The producer's revision, the patch of every version it makes. Raise it when
   * a change to the producer changes what it makes from a source revision
   * already published, so the correction is a new version beside the old.
   */
  revision: number;
  /** Project the sources into body resources. Throws on anything unexpected. */
  project(snapshots: Snapshots, ctx: ProjectContext): Projection;
}

/**
 * A list's version: `{its major}.{the primary source's publication day}.{the
 * producer's revision}`, `1.20260917.0`. A list only ever adds entries
 * (`assertExtends`), so it never breaks a link, and its major moves only with
 * a vocabulary's; the day orders its versions, and the revision makes room for
 * a corrected projection.
 */
export function packageVersionOf(major: number, publishedOn: string, revision: number): string {
  if (!Number.isInteger(major) || major < 1) throw new Error(`a list's major must be a whole number from 1, not ${major}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(publishedOn)) throw new Error(`a source's publication day must be YYYY-MM-DD, not ${JSON.stringify(publishedOn)}`);
  if (!Number.isInteger(revision) || revision < 0) throw new Error(`a producer's revision must be a whole number, not ${revision}`);
  return `${major}.${publishedOn.replaceAll('-', '')}.${revision}`;
}

/** The resource names a list's package defines, its own package resource aside. */
export function resourceNamesOf(document: KanonakDocument): Set<string> {
  const own = document.metadata.namespace_?.package_;
  return new Set(Object.keys(document.body).filter((name) => name !== own));
}

/** The major each package a list imports is stated at, keyed `{publisher}/{package}`. */
export function importMajorsOf(document: KanonakDocument): Map<string, number> {
  const majors = new Map<string, number>();
  for (const import_ of document.metadata.allImports) {
    if (!import_.publisher) throw new Error(`${import_.packageName}: an import with no publisher`);
    majors.set(`${import_.publisher}/${import_.packageName}`, import_.version.major);
  }
  return majors;
}

/** The newest version of a list already published: its resource names, and the major each of its imports states. */
export interface PublishedVersion {
  version: string;
  names: ReadonlySet<string>;
  importMajors: ReadonlyMap<string, number>;
}

/**
 * Refuse a projection that does not extend the list's newest published
 * version: its version must be later, and it must keep every resource name.
 * A retired code stays in the list, deprecated, so a link to it never stops
 * resolving. Within the same major, every package both import must keep its
 * major, since an entry's type names its class at that major.
 */
export function assertExtends(previous: PublishedVersion, version: string, names: ReadonlySet<string>, importMajors: ReadonlyMap<string, number>): void {
  const next = parseVersionString(version);
  const prior = parseVersionString(previous.version);
  if (!next || !prior) throw new Error(`cannot compare versions ${version} and ${previous.version}`);
  if (compareVersions(next, prior) <= 0) {
    throw new Error(`version ${version} is not later than ${previous.version}, the newest published; a source's publication day only moves forward`);
  }
  if (next.major === prior.major) {
    for (const [key, major] of importMajors) {
      const before = previous.importMajors.get(key);
      if (before !== undefined && before !== major) {
        throw new Error(
          `${version} imports ${key} at ${major}.x where ${previous.version} imports it at ${before}.x, in the same major. ` +
            `An entry's type names its class at the version its import states, so a vocabulary's new major is a new major of the list: raise the list's \`major\``,
        );
      }
    }
  }
  const dropped = [...previous.names].filter((name) => !names.has(name));
  if (dropped.length > 0) {
    throw new Error(
      `${version} drops ${dropped.length} resource name(s) ${previous.version} has: ${dropped.slice(0, 10).join(', ')}` +
        `${dropped.length > 10 ? ', …' : ''}. A code list only adds entries: a retired code stays, deprecated, so every link to it keeps resolving`,
    );
  }
}

export function digestOf(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

export function snapshotOf(spec: SourceSpec, text: string): SourceSnapshot {
  return { spec, text, digest: digestOf(text) };
}

export async function fetchSource(spec: SourceSpec): Promise<SourceSnapshot> {
  const response = await fetch(spec.url);
  if (!response.ok) throw new Error(`fetch ${spec.url}: ${response.status} ${response.statusText}`);
  return snapshotOf(spec, await response.text());
}

export type SourceFetcher = (spec: SourceSpec) => Promise<SourceSnapshot>;

/**
 * The resource name for a code: the code in lowercase, as the protocol names
 * an instance, with anything a name cannot carry folded to `-` (after the
 * plugin's own replacements, e.g. `+` → `-plus`), and prefixed with the
 * entry's kind when the code cannot start a name (`0BSD` → `license-0bsd`).
 * Every code these lists hold is case-insensitive by its own standard, so
 * lowercasing loses nothing, and the entry's `cl.code` holds the true code.
 */
export function resourceName(code: string, kind: string, replace: readonly [RegExp, string][] = []): string {
  let name = code;
  for (const [pattern, replacement] of replace) name = name.replace(pattern, replacement);
  name = name.toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  if (!/^[a-z]/.test(name)) name = `${kind}-${name}`;
  if (!/^[a-z][a-z0-9_-]*$/.test(name)) throw new Error(`cannot derive a resource name from code ${JSON.stringify(code)}`);
  return name;
}

/** One projection, fully built: the YAML the package file holds plus its identity. */
export interface BuiltCodeList {
  yaml: string;
  document: KanonakDocument;
  sourceVersion: string;
  version: string;
  snapshots: Snapshots;
  entryCount: number;
  /** Every resource name the package defines. */
  names: ReadonlySet<string>;
}

export class CodeListProducer implements IPackageProducer {
  private current: Promise<BuiltCodeList> | undefined;

  constructor(
    private readonly definition: CodeListDefinition,
    private readonly builder: PackageBuilder,
    private readonly parser: KanonakParser,
    private readonly fetcher: SourceFetcher,
  ) {}

  canProduce(publisher: string, package_: string): boolean {
    return publisher === PUBLISHER && package_ === this.definition.name;
  }

  async resolveVersion(publisher: string, package_: string, range: VersionRange): Promise<Version | null> {
    if (!this.canProduce(publisher, package_)) return null;
    const built = await this.build();
    const candidate = parseVersionString(built.version);
    if (!candidate) throw new Error(`${this.definition.name}: derived version ${built.version} is not a version`);
    // The SDK's operator semantics, over the minimal range the contract carries.
    const asImport = { versionOperator: range.operator, version: range.version, minVersion: range.version } as Import;
    return satisfiesVersionOperator(candidate, asImport) ? candidate : null;
  }

  async produce(publisher: string, package_: string, version: Version): Promise<ProduceResult> {
    if (!this.canProduce(publisher, package_)) {
      throw new Error(`${this.definition.name} is not authoritative for ${publisher}/${package_}`);
    }
    const built = await this.build();
    if (formatVersion(version) !== built.version) {
      throw new Error(
        `${this.definition.name}: asked for ${formatVersion(version)} but the source is at ${built.version} — a code list only produces the version its source is at`,
      );
    }
    return { document: built.document, source: built.yaml, byteCount: Buffer.byteLength(built.yaml, 'utf8') };
  }

  /** Fetch every source (once) and project. The runner uses this directly. */
  build(): Promise<BuiltCodeList> {
    this.current ??= this.fetchAll().then((snapshots) => this.project(snapshots));
    return this.current;
  }

  private async fetchAll(): Promise<Snapshots> {
    const snapshots: Snapshots = {};
    for (const spec of this.definition.sources) snapshots[spec.key] = await this.fetcher(spec);
    return snapshots;
  }

  /** Project given snapshots — pure: the same snapshots always yield the same bytes. */
  async project(snapshots: Snapshots): Promise<BuiltCodeList> {
    const def = this.definition;
    const primary = def.sources[0];
    if (!primary) throw new Error(`${def.name}: a code list needs at least one source`);
    for (const spec of def.sources) {
      if (!snapshots[spec.key]) throw new Error(`${def.name}: no snapshot for source ${spec.key}`);
    }
    const sourceVersion = primary.version(snapshots[primary.key]!.text);
    const version = packageVersionOf(def.major, primary.publishedOn(snapshots[primary.key]!.text), def.revision);

    const book = this.builder.imports();
    importVocabulary(book, 'core-kanonak', 'kan'); // the home of `Package`, which the header names (builtin-import-rule)
    importVocabulary(book, 'core-rdf', 'rdfs'); // so `label`/`comment` resolve identically everywhere
    const cl = importVocabulary(book, 'code-lists', 'cl');
    const prov = importVocabulary(book, 'provenance', 'prov');

    const projection = def.project(snapshots, { book, snapshots, sourceVersion });

    const sources = def.sources.map((spec) => {
      const snapshot = snapshots[spec.key]!;
      return {
        type: `${prov}.Standard`,
        label: spec.label,
        [`${prov}.sourceUrl`]: spec.url,
        [`${cl}.sourceVersion`]: spec.version(snapshot.text),
        [`${cl}.sourceDigest`]: snapshot.digest,
      };
    });
    const record: Record<string, unknown> = {
      type: `${cl}.CodeList`,
      label: def.sourceLabel,
      comment:
        `The provenance of this package: projected from the ${def.sourceLabel} at its ` +
        `${sourceVersion} revision by the ${def.name} producer in the kanonak-protocol/code-lists ` +
        `repository. Verify against each source by its URL and digest; regenerate by running the producer.`,
      [`${cl}.source`]: sources.length === 1 ? sources[0] : sources,
      [`${cl}.producer`]: def.name,
      [`${cl}.entryClass`]: projection.entryClasses,
      [`${cl}.entryCount`]: projection.entryCount,
    };

    const built = await this.builder.buildNamed({
      publisher: PUBLISHER,
      name: def.name,
      version,
      book,
      header: {
        label: def.label,
        ...(projection.header ?? {}),
      },
      body: { [def.sourceName]: record, ...projection.body },
    });

    const parsed = this.parser.parseWithErrors(built.yaml);
    if (parsed.errors?.length || !parsed.document) {
      const first = parsed.errors?.[0];
      throw new Error(`${def.name}: produced YAML does not parse: ${first?.message ?? 'unknown error'}`);
    }
    return {
      yaml: built.yaml,
      document: parsed.document,
      sourceVersion,
      version,
      snapshots,
      entryCount: projection.entryCount,
      names: resourceNamesOf(parsed.document),
    };
  }
}

/** Emit a scalar for one value and a list for several — the shape the rest of the repo uses. */
export function oneOrMany<T>(values: readonly T[]): T | T[] | undefined {
  if (values.length === 0) return undefined;
  return values.length === 1 ? values[0] : [...values];
}
