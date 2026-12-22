/** For tests: start the database as the app does, where `bootstrapDatabase` is told what the check found. */
type Bootstrap = typeof import('./sqlite-bootstrap');

/** The module, with a `bootstrapDatabase` that runs the check first and gives it the answer. */
export function withCheckedStart(module: Bootstrap, wasAdopted = false) {
  const bootstrapDatabase = async () =>
    module.bootstrapDatabase(await module.checkLegacyAdoption(wasAdopted));
  return { ...module, bootstrapDatabase, checkLegacyAdoption: () => module.checkLegacyAdoption(wasAdopted) };
}
