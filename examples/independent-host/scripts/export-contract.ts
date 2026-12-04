// Writes the host's contract (what features may use) for the runtime and for review.
import { eachform } from '../src/eachform.ts';

const { digest } = await eachform.writeContract('eachform/contract.json');
console.log(`${digest}  eachform/contract.json`);
