import { describe, expect, it } from 'vitest'
import { extractJson } from '../src/llm/extract.js'

const FENCE = '`'.repeat(3)

describe('extractJson', () => {
  it('finds an object inside prose with no fence', () => {
    expect(extractJson('Here you go: {"a":1} enjoy')).toEqual({ a: 1 })
  })

  it('finds an array inside prose', () => {
    expect(extractJson('list: [1,2] ok')).toEqual([1, 2])
  })

  it('skips a stray brace before the real object', () => {
    expect(extractJson('use {braces} carefully {"a":1}')).toEqual({ a: 1 })
  })

  it('ignores braces and escaped quotes inside strings', () => {
    const value = { s: 'a } " {b', n: 2 }
    expect(extractJson('note: ' + JSON.stringify(value) + ' end')).toEqual(value)
  })

  it('prefers the last fenced block', () => {
    const text = ['first:', FENCE + 'json', '{"a":1}', FENCE, 'then:', FENCE + 'json', '{"a":2}', FENCE, ''].join('\n')
    expect(extractJson(text)).toEqual({ a: 2 })
  })

  it('returns undefined when there is no JSON', () => {
    expect(extractJson('no json here {not json} at all')).toBeUndefined()
    expect(extractJson('')).toBeUndefined()
  })
})
