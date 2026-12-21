// No user input. The native loader already exercises the model with dummy inputs.
import { join } from 'node:path';
import { isolate, nativeEncoder, save, verifyModel } from '../experiment.mjs';
import { deviceProof, workspace } from './contract.mjs';

const [base,split] = process.argv.slice(2);
const root = workspace(base,split);
const dir = join(root,split+'-probe');
isolate(join(dir,'home'));
const cache = join(base,'models');
const encoder = await nativeEncoder(cache,verifyModel(cache,'B'));
await encoder({action:'load'});
save(join(dir,'probe.json'),deviceProof());
