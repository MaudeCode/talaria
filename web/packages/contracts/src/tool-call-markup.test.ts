import { describe, expect, it } from 'vitest'
import { stripToolCallXml } from './tool-call-markup.js'

describe('stripToolCallXml', () => {
  it.each([
    ['Hi <function_calls><invoke name="x"/></function_calls> there', 'Hi  there'],
    ['Prose\n<function_calls><invoke', 'Prose'],
    ['<tool_call>{"a":1}</tool_call>after', 'after'],
    ['Prose <｜DSML｜function_calls><｜DSML｜invoke name="x"></｜DSML｜function_calls>', 'Prose'],
    ['plain **md** <b>x</b>', 'plain **md** <b>x</b>'],
    ['plain **md** <b>x</b>\n', 'plain **md** <b>x</b>\n'],
    // Markup an answer writes as Markdown code is literal.
    ['Use `<function_calls>` and `<tool_call>` tags.', 'Use `<function_calls>` and `<tool_call>` tags.'],
    ['Example:\n```xml\n<function_calls><invoke/></function_calls>\n```\nDone <tool_call>{}</tool_call>', 'Example:\n```xml\n<function_calls><invoke/></function_calls>\n```\nDone'],
  ])('%j reads %j', (raw, shown) => {
    expect(stripToolCallXml(raw)).toBe(shown)
  })
})
