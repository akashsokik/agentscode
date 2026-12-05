import assert from 'node:assert/strict';
import test from 'node:test';
import { currentRoutes, savedRoutes } from './contract/routesOracle.ts';

// The contract route sweep (tests/contract/userAuth.test.ts, ACH-256) reads the API's routes from
// tests/contract/routes.json, because the server it sweeps may be a black box. This keeps that list
// the app's own: a route added or removed without regenerating it fails here, not in a contract run.
test('tests/contract/routes.json lists exactly the routes and open routes the app mounts', () => {
  const current = currentRoutes();
  const saved = savedRoutes();
  assert.deepEqual(saved, current, 'regenerate it: node --import ./tests/isolate.ts tests/contract/routesOracle.ts --write');
  assert.ok(current.routes.length > 60);
});
