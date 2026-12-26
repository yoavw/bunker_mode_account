// esbuild `inject` shim: the vendor hardware libraries expect a global Buffer.
import { Buffer } from 'buffer';
export { Buffer };
