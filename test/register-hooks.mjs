/**
 * Test-only resolver: make the packages DSH supplies from its installation
 * resolve when tests run outside the Harness loader.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

const SHIMS = new Map([
  ['undici', '/opt/dsh/node_modules/undici/index.js'],
  ['@deepseek-ai/schemastery', '/opt/dsh/node_modules/@deepseek-ai/schemastery/lib/index.mjs'],
])

registerHooks({
  resolve(specifier, context, nextResolve) {
    const target = SHIMS.get(specifier)
    if (target !== undefined) {
      return { url: pathToFileURL(target).href, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})
