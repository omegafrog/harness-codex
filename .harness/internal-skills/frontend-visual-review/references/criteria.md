# Frontend visual review criteria

Every item is a check the review must give a verdict on: pass, fail or n/a, with evidence.

## S. Fits the service's style
- S1. Existing components are reused. Buttons, inputs, tables and cards match the existing screens in shape and behaviour, and no look-alike new component is made.
- S2. Side-by-side comparison: the reviewer puts screenshots of existing screens of the same service next to the new screen. It checks colour, spacing, type and radius for mismatches.
- S3. Colour roles are consistent. The primary colour is only for the primary action, red means danger and green means success, and the brand colour is not used as decoration.
- S4. Screens of the same kind share a layout: search, filters, table and pagination sit in the same places.
- S5. Tone and terms are consistent: politeness level, verb-form button labels, and one name per thing.
- S6. Density fits the service: admin tools are dense, consumer screens are airy.
- S7. Icons use one style (line or filled, one size and one weight).
- S8. No template tells: no tracked uppercase eyebrows, no single accented word in a headline, no meaningless 01/02/03.
- S9. Light and dark themes are both checked, when the service supports dark.

## R. Readability
- R1. Body text is at least 16px and secondary text at least 13px.
- R2. Line-height is 1.5–1.7, and lines are not over-long (under 80 Latin characters).
- R3. Contrast is at least 4.5:1 for text and 3:1 for large text and UI parts.
- R4. Type has 3–4 roles distinguished by size and weight, with no bold overuse.
- R5. Korean line breaks: titles, buttons and labels don't break mid-word (`keep-all`).
- R6. Truncated text shows in full on hover or focus.

## H. Hierarchy and flow
- H1. The screen's purpose and the next step are clear within 3 seconds.
- H2. Importance order is visible: the most important element is biggest and strongest, and the areas don't all have equal weight.
- H3. Related items are grouped, and separate groups are set apart.
- H4. Layout follows task order, top to bottom and left to right.
- H5. The current selection and filter state stay visible.
- H6. Going back keeps state: scroll position and filters survive list → detail → back.
- H7. The same information is not shown twice.

## I. Interaction amount
- I1. One primary button per region (screen, panel or dialog).
- I2. Buttons have three levels: primary, then secondary, then text.
- I3. Many choices are grouped or hidden behind "more" (above 3–4 in a row). Advanced options appear on demand.
- I4. Needed actions are not hidden: frequent actions are within 1–2 clicks.
- I5. No duplicate buttons for the same action.
- I6. Destructive actions are separated and need a confirm step or undo.
- I7. Frequent buttons are big and near the work (Fitts).

## F. State and feedback
- F1. Loading, empty, error and success states each offer a next action.
- F2. Error copy says the cause and the fix.
- F3. Double submit is prevented: the control is disabled with progress shown while the request runs.
- F4. The result of an action is visible.
- F5. Response time: pressed feedback within 0.1s, a loading indicator after 1s, a progress indicator after 10s.

## L. Overflow and width
- L1. No horizontal scroll, clipping or overlap at 390, 768, 1280 and 1440px.
- L2. Long Korean names (40+ characters), long IDs and empty values don't break the layout.
- L3. Many rows stay height-bounded: 200 rows use pagination or an inner scroll.
- L4. Paired elements align: checkbox with its label, icon with its text.
- L5. No layout shift on load: placeholders match the final size.

## A. Accessibility (minimum)
- A1. Inputs have labels, and icon-only buttons have accessible names.
- A2. Hit targets are at least 24px, and 44px on mobile.

## P. No AI slop in copy and structure
- P1. No heading followed by an intro sentence that restates it.
- P2. No needless titles or subtitles: no eyebrow labels, no section heading over a single item, no ritual headings.
- P3. No sentence explaining what the UI already shows.
- P4. Buttons read verb + object ("변경 저장", "질문 생성"), not "확인" or "제출".
- P5. No vague errors ("문제가 발생했습니다").
- P6. Empty states give a next action.
- P7. No marketing structures inside service screens: hero, slogan, centred big title, welcome greeting.
- P8. No meaningless decoration: icon tile on every heading, decorative chart or badge, emoji icons, purple gradient.
