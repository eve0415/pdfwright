// Reads the entries of a package from its manifest's exports maps, so that the checks of each entry follow the manifests rather than a list of their own.
// It uses no Node API, so the tests of every runtime read the manifests through it too.

/** One subpath of a package, with the source module the workspace resolves it to and the files its published form resolves it to. */
export interface PackageEntry {
  /** The key in the exports maps, such as `.` or `./testing`. */
  readonly subpath: string;
  /** What a consumer imports, such as `@pdfwright/core/testing`. */
  readonly specifier: string;
  /** The source module, relative to the package directory. */
  readonly source: string;
  /** The published declaration file, relative to the package directory, or undefined for a private package. */
  readonly types: string | undefined;
  /** The published module, relative to the package directory, or undefined for a private package. */
  readonly module: string | undefined;
}

/** A package manifest's name and its entries in exports-map order. */
export interface PackageManifest {
  readonly name: string;
  readonly private: boolean;
  readonly entries: ReadonlyArray<PackageEntry>;
}

const relativeTarget = (file: string, key: string, value: unknown): string => {
  if (typeof value !== 'string' || !value.startsWith('./')) {
    throw new Error(`${file}: the exports target of ${key} is not a ./ path`);
  }
  return value.slice(2);
};

const exportsMap = (file: string, where: string, value: unknown): ReadonlyMap<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${file}: ${where} is not a map of subpaths`);
  }
  const map = new Map(Object.entries(value));
  for (const key of map.keys()) {
    if (key !== '.' && (!key.startsWith('./') || key.includes('*'))) {
      throw new Error(`${file}: ${where} has the key ${key}, which is not . or a ./ subpath without a pattern`);
    }
  }
  if (map.size === 0) {
    throw new Error(`${file}: ${where} names no entry`);
  }
  return map;
};

const conditionTarget = (file: string, key: string, conditions: unknown, condition: 'types' | 'default'): string => {
  if (typeof conditions !== 'object' || conditions === null || !(condition in conditions)) {
    throw new Error(`${file}: publishConfig.exports ${key} has no ${condition} condition`);
  }
  return relativeTarget(file, key, Object.entries(conditions).find(([name]) => name === condition)?.[1]);
};

/** The entries a manifest declares; throws when its exports maps take a form these checks do not read, or when `exports` and `publishConfig.exports` name different subpaths. */
export const readManifest = (file: string, manifest: unknown): PackageManifest => {
  if (typeof manifest !== 'object' || manifest === null || !('name' in manifest) || typeof manifest.name !== 'string') {
    throw new Error(`${file} has no package name`);
  }
  const { name } = manifest;
  const isPrivate = 'private' in manifest && manifest.private === true;
  const source = exportsMap(file, 'exports', 'exports' in manifest ? manifest.exports : undefined);
  let published: ReadonlyMap<string, unknown> | undefined;
  if (!isPrivate) {
    const publishConfig = 'publishConfig' in manifest ? manifest.publishConfig : undefined;
    published = exportsMap(
      file,
      'publishConfig.exports',
      typeof publishConfig === 'object' && publishConfig !== null && 'exports' in publishConfig ? publishConfig.exports : undefined,
    );
    const sourceKeys = [...source.keys()].toSorted();
    const publishedKeys = [...published.keys()].toSorted();
    if (sourceKeys.join('\n') !== publishedKeys.join('\n')) {
      throw new Error(`${file}: exports names ${sourceKeys.join(', ')} but publishConfig.exports names ${publishedKeys.join(', ')}`);
    }
  }
  const entries = [...source].map(([subpath, target]): PackageEntry => {
    const conditions = published?.get(subpath);
    return {
      subpath,
      specifier: subpath === '.' ? name : `${name}/${subpath.slice(2)}`,
      source: relativeTarget(file, subpath, target),
      types: conditions === undefined ? undefined : conditionTarget(file, subpath, conditions, 'types'),
      module: conditions === undefined ? undefined : conditionTarget(file, subpath, conditions, 'default'),
    };
  });
  return { name, private: isPrivate, entries };
};
