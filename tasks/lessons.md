# Lessons

## 2026-12-04: a native select inside display type

jango corrected the headline dropdowns twice: the macOS menu opened at headline size, and still did after an invisible 16px select was laid over the word.

- A native select's popup is drawn by the system. I could not screenshot it, so I reported a fix I had not seen working. When the thing being fixed cannot be observed in my browser, say that first and do not call it fixed.
- For a choice set in display type, build the menu ourselves: a button plus a list of links. Native controls stay the default everywhere the control sits at body size.
