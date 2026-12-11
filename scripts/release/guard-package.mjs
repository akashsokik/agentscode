// ACH-449: validate the actual staged app, including electron-builder's production dependencies.
import path from 'node:path';
import { retiredServerProblem } from '../bundle-guard.mjs';

export default function guardPackage(context) {
  const resources = context.electronPlatformName === 'darwin'
    ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : path.join(context.appOutDir, 'resources');
  const problem = retiredServerProblem(path.join(resources, 'app'), resources);
  if (problem) throw new Error(`[bundle-guard] ${problem}`);
}
