#!/usr/bin/env tsx
/** The former CLI bypassed normal native source authorization and used the
 * retired extractor. It must not read an arbitrary file, create a legacy case,
 * supply default units, or launch sourcing. Records remain untouched. */
import { RETIRED_PROCUREMENT_REASON } from "../lib/procurement/retiredWorkflow";

console.error(RETIRED_PROCUREMENT_REASON + " Submit the request through an authorized Argus intake channel instead.");
process.exitCode=2;
