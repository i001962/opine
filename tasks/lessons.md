# Lessons

## 2026-12-04: a native select inside display type

jango corrected the headline dropdowns twice: the macOS menu opened at headline size, and still did after an invisible 16px select was laid over the word.

- A native select's popup is drawn by the system. I could not screenshot it, so I reported a fix I had not seen working. When the thing being fixed cannot be observed in my browser, say that first and do not call it fixed.
- For a choice set in display type, build the menu ourselves: a button plus a list of links. Native controls stay the default everywhere the control sits at body size.

## A gesture must be a continuous function of the pointer (jango, 2026-12-04)

jango: "at no point should a drag cause the graph to jump". Three things I had built jumped: a search over candidate shapes on every move (the best candidate flips between distant shapes), a dead zone whose full offset landed on the first counted move, and live market ticks rescaling the frame under the hand. Rule: map pointer distance to the shape directly, measure a drag from where it starts counting, hold live data still for the length of a gesture, and when a shape is invalid keep the last one drawn. Check by stepping a simulated drag one pixel at a time and logging the largest change between steps, before reporting a gesture as done.

## No native select anywhere on this site (jango, 2026-12-04, third time)

I used a styled native `<select>` for Take now / Rest after jango had already rejected native selects twice in the headline. The closed control looked right, the open menu is the OS's and landed off to the side at the wrong size. Rule for Probility: every dropdown is `src/components/Pick.tsx`. I cannot see a native menu in Playwright, which is itself the signal not to ship one.

## Do not replace a liked interaction to make room for a new one (jango, 2026-12-05)

To let the profit chart be shaped, I replaced the curve gestures with a brush. jango: "i really dont like this brush method. the curve was better before." A tester had praised the gestures an hour earlier, and I had named the feel as the risk myself.

- A new capability goes on top of an interaction people like, never in its place. Ask "can the old gesture stay exactly as it is?" first, and only offer a replacement when the answer is no.
- When I name a risk in my own proposal, the first thing built is the smallest thing that tests that risk, on a branch, before anything depends on it. (This part went right: main was never touched.)
- Before designing a control that edits an output (the profit line), check that the output is a faithful image of the input. Here it is not: `prepare` keeps at most six orders, so the line is a summary and a drag on it can be dropped.
