# wealthfolio-cas-importer

Import Indian CAS statements (CAMS/KFintech, NSDL/CDSL) into Wealthfolio

The add-on reads a Consolidated Account Statement (CAS) PDF with
[casparser](https://github.com/codereverser/casparser), running under
[Pyodide](https://pyodide.org) in a Worker inside Wealthfolio's add-on sandbox. The statement is
parsed on the device. A detailed statement from CAMS or KFintech is imported as transactions; a
summary statement from CAMS or KFintech, or a statement from NSDL or CDSL, the depositories, is
imported as holdings (see [Summary and depository statements](#summary-and-depository-statements)).

The add-on needs Wealthfolio 3.13.0 or newer (see [Install](#install)). For Wealthfolio 3.12.0, use
v2.2.0 from [Releases](https://github.com/jay-tau/wealthfolio-cas-importer/releases), and for
3.11.0, v1.2.0. v3.0.0, v3.1.0 and v3.2.0 were each checked in Wealthfolio 3.13.0's desktop app on
Linux and Windows ([v3.0.0](https://github.com/jay-tau/wealthfolio-cas-importer/issues/195),
[v3.1.0](https://github.com/jay-tau/wealthfolio-cas-importer/issues/218),
[v3.2.0](https://github.com/jay-tau/wealthfolio-cas-importer/issues/229)).
[v3.3.0](https://github.com/jay-tau/wealthfolio-cas-importer/issues/342),
[v3.3.1](https://github.com/jay-tau/wealthfolio-cas-importer/issues/362),
[v3.4.0](https://github.com/jay-tau/wealthfolio-cas-importer/issues/405),
[v3.4.1](https://github.com/jay-tau/wealthfolio-cas-importer/issues/429) and
[v3.5.0](https://github.com/jay-tau/wealthfolio-cas-importer/issues/437) were each checked in
Wealthfolio 3.13.1's desktop app on Linux and Windows. None of these releases has been tried in
Wealthfolio's web app or on macOS. Earlier releases were checked in the desktop app on Linux
(3.11.0 and 3.12.0) and Windows (3.11.0 and 3.12.0), and in the web app (3.12.0, in Chromium).

To import, choose or drop the PDF under **Add your statement** and enter its password, if it has
one; with a password saved, the add-on uses it until you choose **Use a different password** or it
doesn't open a PDF, and **Use your saved password**, under the password field, goes back to it. Once
the statement is read, one Review screen shows, in this order:

- **Transactions, 1 Apr 2019 to 30 Jun 2026**, the statement's period, then the registrar, the
  investor's name as printed ("A. Investor and B. Investor" for a family statement) and the file.
  **Use another file** goes back to choosing a file, asking "Discard your 3 changes and choose
  another file?" first if anything was answered, changed, chosen or typed. Nothing about the review is
  remembered until you import or finish, so discarding drops it all.
- The counts: funds, ready, not included, and questions. Each investor's fund counts once, however
  many folios and accounts it's in, as it does in **Ready to import**'s heading and the bar: a fund
  two investors on a family statement hold counts twice. A fund isn't counted as not included while
  its possible duplicates wait for your answers. The question count goes to the first open
  question. It includes the account choice and the bank matches under **Save to**, and says so ("6
  questions: the account choice and 5 fund questions"), as does the bar; **Questions for you** counts
  its own cards, and while any of those are open beside them it's titled **Fund questions**, or
  **Other questions** when a card asks something else.
- **Check these against the PDF before importing** shows warnings in plain words, naming each fund
  as the rest of the screen does. For a fund whose rows don't add up to a balance the statement
  prints, it shows the difference ("Fictiva Flexi Cap Fund:
  after the SIP purchase on 10 Oct 2023, its rows add up to 1,831.591 units, but the statement
  prints 1,925.629. A row may be missing or misread."). A closing balance isn't repeated here when
  the add-on's own sum finds that the fund's rows don't add up to it either: the fund's
  "transactions don't add up" question gives it. When the add-on has at least one transaction it
  can compare in that part of the folio and Wealthfolio already has them all, as after importing
  the fund with its difference, there's no question. The closing balance is shown here once, even
  when casparser warns about it too ("Fictiva Flexi Cap Fund: its rows add up to 2,798.066 units, but the statement's
  closing balance is 2,892.104. A row may be missing or misread."). For a fund casparser couldn't
  read at all, the warning gives its page or where it was and the text printed there. Its
  transactions aren't imported, so add them in Wealthfolio. Any other warning says "casparser found
  something it couldn't read cleanly", with casparser's message to copy and report.
- **Save to**: folios with one PAN share that PAN's box, named by the investor ("A. Investor's funds").
  Choose the Wealthfolio account that tracks their transactions, or "Don't import them". Wealthfolio doesn't
  allow fund purchases in a credit card account, so the funds' list leaves them out.
  **Bank account for purchases and payouts (optional)** lists accounts that track transactions, credit
  cards included, with "None: don't add bank transfers" chosen the first time (see [Bank account](#bank-account)).
  The choices made last time are preselected if they still fit. When there's no account the funds
  can go to and none was remembered for them, **Save to** preselects a new one, created when you
  import (see [New accounts](#new-accounts)).
  Two accounts with the same name are told apart here and everywhere else on the screen (see
  [Accounts with the same name](#accounts-with-the-same-name)).
  Under **Save part of it to another account**, each folio can go to another account, a new one of its
  own or "Don't import", and have its own bank account. A folio printed under both names of a renamed
  fund house (see [What the add-on keeps](#what-the-add-on-keeps)) has one set of choices with both
  names. If only one PAN appears in its entries on Review, even if one name has none, the folio is a
  row in that PAN's box, where "Same as above" covers both names. A folio with no PAN on Review has
  its own box, "… (no PAN printed)". A folio with different PANs also has its own box,
  "… (different PANs printed)". Review keeps a usable remembered choice for its funds or asks you to
  choose an account, even when a new one would usually be preselected.
  A remembered account that's hidden, archived, no longer listed or tracks holdings asks
  you to choose again, and so do a credit card remembered for the funds ("Chosen before: Visa card,
  which is a credit card. Credit cards can't hold fund purchases, so choose again.") and a bank
  account that's also the funds' account. Closed schemes, with no units at either end and nothing
  to import, are skipped.
- The bank matches, right under the bank account they're for, as a question: see
  [Bank account](#bank-account).
- **Questions for you**: each fund with no confirmed Wealthfolio fund, as one card with what the
  statement prints, why it's asked, its results and **Search by fund code**, as on the
  [holdings Review screen](#summary-and-depository-statements). Its units are those of the folios
  being imported, and a fund in more than one folio says how many of its folios they're in ("8.053
  units · in 1 of its 2 folios" when the other is set to "Don't import"). The add-on searches by the ISIN
  printed on the statement, and by the fund's name if the ISIN finds nothing or none is printed;
  name-search results can be other funds. Each result says whether its plan and option (Direct or
  Regular; Growth, which some names call Cumulative, or IDCW, which older names call Dividend) match
  the statement's, in spellings such as "Direct Plan - Growth", "Dir Gr" or Yahoo's "Reg Wk IDCW-R". A
  name that doesn't give its plan or option says so: the add-on doesn't guess it. **Use this fund**
  confirms one, and **Skip this fund** leaves it out. The asset that holdings imports price from
  statements isn't offered: detailed imports don't use the statement's prices. An answered question
  becomes one line with **Change answer**.

  Two more questions come up only when they're needed, a card each, and the import waits for their
  answers. A transaction Wealthfolio may already have, entered by hand or flagged by Wealthfolio's
  check, is worded from its movement ("This purchase may already be in Mutual funds", "This
  redemption …", "This cash dividend …") and shows both rows: "On this statement: 3 Jul 2026 ·
  Purchase · Fictiva Midcap Fund · 61.350 units · ₹5,000" and "Already in Mutual funds: 3 Jul 2026 ·
  Buy · … · entered by hand on 4 Jul 2026". Both can be real, and the card says what they share,
  calling them equal only when their day, units and amount are ("Two transactions on one day with the
  same units can both be real."): **Skip this transaction** is the safe answer, and **Import it as
  another purchase** imports it. More than three go under one heading. A fund whose rows don't add up to its closing units ("Fictiva
  Credit Risk Fund's transactions don't add up. They add up to 1,204.500 units; the statement says
  1,250.000.") has **Skip this fund** as the safe answer, and **Import with this difference**. It
  isn't asked when Wealthfolio has all the transactions the add-on can compare in that part of the
  folio, provided there's at least one. Until you answer **Import with this difference**, the
  remaining transactions that can be imported wait or are skipped by your answer. Only after that
  answer can they be imported, asked about as possible duplicates or matched with bank entries.
  Those Wealthfolio has count as imported before, even while the question is open and after **Skip
  this fund**. The add-on looks for matches for the other transactions first, so those keep their
  matches. Rows the add-on can't import keep their own reasons under **Not included**, as in any
  fund. An answer stays until what it was given for changes. A possible duplicate is asked again when its
  rows change, as with another fund for it or another account for its folio, or when the activity
  Wealthfolio matched it with changes, such as one edited in Wealthfolio before the page is opened
  again; a fund whose rows don't add up, when its fund or its folio's account or bank account
  changes. Confirming another fund, AMFI matching one, or choosing for another folio keeps them. When
  an equal question is about another folio, each card names its folio in its heading, its buttons
  and its answered line ("This purchase in folio 7712045 may already be in Mutual funds"), and a
  possible duplicate's "On this statement:" line names its folio ("3 Jul 2026 · Purchase · Fictiva
  Liquid Fund, folio 7712045 · …"). The question about rows that don't add up is for that part of
  the folio. If the same fund is listed twice in one folio and both need an answer, each gets its
  own question. Skipping one leaves out its remaining transactions. A merger with another fund on
  the statement, or a gift or transmission with another folio, is imported as a pair only after
  **Import with this difference** for each
  side whose rows don't add up. When another folio being imported lists a fund named the same, the
  card names its folio in the same places ("Fictiva Credit Risk Fund's
  transactions in folio 7712045 don't add up"), as do its summary in the bar and, once skipped, its
  line under **Not included**. When the statement lists more than one row of a fund in one folio with the
  same movement, day and amount, such as two SIPs of ₹5,000 on one day, each one is numbered by its
  place among them in the statement's order, which no answer changes, after its movement in its
  card's heading, its "On this statement:" line, its buttons and its answered line: "This purchase
  (1 of 2) may already be in Mutual funds", "3 Jul 2026 · Purchase (1 of 2) · Fictiva Liquid Fund ·
  61.350 units · ₹5,000", "₹5,000 purchase (1 of 2) of Fictiva Liquid Fund on 3 Jul 2026: skipped".
  The card says what's counted: "The statement lists 2 purchases of ₹5,000 in this fund and folio on
  3 Jul 2026; this is the first." A card is numbered even when it's the only one of them asked about.
  A bank check's pairs and the rows of **See every transaction** are numbered the same way after their
  movement, asked about or not and whatever was skipped ("Purchase (1 of 2) · 3 Jul 2026 · ₹5,000,
  from Savings", "purchase (1 of 2)"), and name the folio when a fund the screen names the same has an
  equal row in another folio ("Fictiva Liquid Fund, folio 7712045"), so each can be matched to its
  card and its row in the PDF.
- **Ready to import**: each fund with new transactions, a row for each account it goes to, with its
  plan and option, where its prices come from (and whether it was chosen before or by you) and
  **Change**, its **New transactions** ("38 imported before" under them) and its **Units after
  import**: the units Wealthfolio has at the statement's end, with what the import sends. A fund
  whose units then won't match the statement's
  says so ("After import: 1,204.500 units · Statement: 1,250.000. Imported with the difference you
  accepted.", or "Includes another purchase you chose."; another cash dividend you chose adds
  income instead: "Includes another cash dividend you chose: ₹500 more income."). With more than
  five rows, only the first three, the ones just changed and those with something to check show
  until **Show all**: a note about units that won't match or extra income, a plan or option warning
  ("Statement: Direct · Growth. Chosen: Regular · Growth. Different plan.", or "Chosen listing's
  plan and option are unknown.") or a listing quoted in another currency than rupees. A fund with
  nothing new is one line under the table. A family statement's funds are grouped by investor and
  account ("A. Investor → Mutual funds").
- **Not included in this import**: a fund that starts with units bought before the statement, which
  Wealthfolio doesn't have ("Earlier purchases needed", with **How to fix**), saying how many of its
  transactions wait, or that the statement has none for it ("…, and the statement has no
  transactions for it.", naming the folios that have none when others have some, or their empty
  parts when another part of the same folio has transactions for the fund, and **How to fix**
  doesn't say to read it again); how many units each account needs and from which folios when
  its folios go to more than one ("Units needed:
  100.000 in Mutual funds, from folio 7712045; 200.000 in Family funds, from folio 91234567."),
  what an account already has of the fund before the statement: how many more to add ("50.000 in
  this account before 1 Apr 2023, so 50.000 to add"), how many too many, with its transactions to
  check, or that a split or option expiry there keeps its units from being counted, with that to
  check instead, and that a new account they go to won't be created when nothing ready to import
  goes into it (see [New accounts](#new-accounts)); funds you skipped, with **Change**, which asks
  about the fund again; folios set to "Don't import"; funds you skipped because their rows don't
  add up, with **Change**, which opens that question again; each fund's possible duplicates you
  skipped ("Fictiva Liquid Fund: 3 possible duplicates skipped by your answer."); and transactions
  left out, each with why.
- **Transactions in this statement**: how many there are, and what happens to each: to import,
  imported before, possible duplicates waiting for your answer or skipped or imported by it, waiting
  for your answers or for earlier purchases, in skipped funds or folios not imported, or left out,
  with why. The parts add up to the total.
- A bar that stays at the bottom: what's left before importing, or what will be imported ("Import
  136 transactions for 8 funds into **Mutual funds**.", or "Create the Wealthfolio account **Mutual
  funds** and import 136 transactions for 8 funds into it." for a new account), which funds' units
  won't match the statement afterwards, how each bank account's movements go, and what your answers
  did ("1 possible duplicate skipped by your answer."), with **See every transaction**, which shows
  each activity with its cash and status ("Not imported" for one that waits for, or was skipped by,
  the answer about a fund whose rows don't add up, naming that fund), and **Import 136 transactions** (**Create account and
  import 136 transactions** with a new account), just **Import** while what will be imported is
  worked out or when it couldn't be. With nothing to import, it
  says why ("Nothing new: every transaction on this statement is already in Wealthfolio.", or
  "Nothing new: this statement has no transactions." when it has none and nothing is under **Not
  included in this import**; with something there, "This statement has no transactions. See what's
  not included above.") and has **Finish**. In a narrow window it keeps to its first line, or
  one line for several accounts ("Import 13 transactions for 4 funds into 2 accounts."), and its
  buttons, with the rest behind **Details** beside them, which says how many warnings are there.

The plan is worked out again as you answer, from reads of Wealthfolio that are repeated when you open
the add-on's page again. After the import, the result compares each imported fund's units in
Wealthfolio with the statement's closing balance. A fund the import adds to Wealthfolio gets the
statement's name. When Wealthfolio then fetches the fund's profile, a name in it, such as a Yahoo
listing's, replaces the statement's; a Yahoo listing without a name keeps it. When you choose
**Import with this difference** and import transactions for that fund, the result shows any unit
difference. Check its rows against the PDF and add or correct the missing ones in Wealthfolio.

A purchase costs the statement's units × NAV plus stamp duty; a redemption pays units × NAV less
STT and TDS. Some older CAMS and KFintech layouts print no NAV column. In **See every transaction**,
an asterisk marks each NAV casparser calculated as amount ÷ units, rounded to four places. When one
of these trades has tax shown, the add-on takes the statement amount as before those charges. The
add-on uses a derived NAV the same way it uses a printed NAV. The price can differ from the fund's NAV
for that day. For a fund priced by hand, it also becomes the fund's price for that day.

Review imports units received or passed on by transmission as [Transmission](#transmission) says,
and bonus units as [Bonus units](#bonus-units) says. If the add-on can match a reversal to one
earlier purchase, redemption or switch by units and amount, it leaves out both rows. A reversal has
to name a switch for the add-on to match them. If a merger reversal matches one half of a
conversion, Review also leaves out the other half. Review holds a conversion when an unmatched
reversal could affect one of its legs on the same day. Check reversals by hand when there's no
unique match, when an earlier reversal is already matched with the trade, when they may undo an
earlier reversal, when they move units in the same direction as the named trade or switch, or when
they reverse a reinvested dividend. Reversals of bonus units, transmissions and segregated credits
are matched as [Bonus units](#bonus-units), [Transmission](#transmission) and
[Segregated portfolios](#segregated-portfolios) say. Review treats “Account Closed OR Transferred” as a possible
failed purchase and leaves out any earlier purchase that could match it. For a match by figures,
verify which trade the reversal undoes against the PDF. Confirm the fund and the saved rows before
deleting any past imports. Unlink a linked transfer before deleting either side and keep any row
from your bank statement.

casparser lists each charge on a row of its own after its transaction, without linking the two, so
a charge goes with the one transaction of its fund and folio on its day that it can belong to:
stamp duty with a purchase, a switch in or a reinvested dividend; STT with a redemption or a switch
out; TDS with a redemption, a switch out or a dividend. Bonus units and units received by
transmission can also be candidates for stamp duty. Units passed on by transmission can be
candidates for STT or TDS. When casparser 1.4.1 would have read a reversal as a trade, it can take
that trade's charges. Other reversals, gifts, segregated credits and unreadable rows can be
candidates for any charge. A gift, transmission, segregated credit or bonus allotment with an
attached charge is left out, even if the charge has a blank or zero amount. With more than one candidate, the add-on
leaves them out unless casparser 1.4.1 would have read
them as the same type that can create an activity, they have the same units and amount, and the day has one
charge of that kind for each, all for the same positive amount. Then each gets one, in the
statement's order.

An activity also keeps each of its charges as a tax line labelled "Stamp duty", "STT" or "TDS". The
lines add up to its tax, and the activity's details list them under it; they change no figure.
Wealthfolio 3.13.1's activity form also shows the lines it can edit, with their labels, under
**Tax** (**Withholding tax** for a dividend). While these lines are shown, the tax is their sum and
can't be typed: editing a line changes it, and saving a change to the notes keeps the lines.
Activities that add-on version 2.2.0 or earlier imported have only the total, and importing the
statement again doesn't add the lines, since Wealthfolio already has those activities. In 3.13.1's
form, **Break down** under such a total adds a first line for the whole total: give it a label and
save. Removing the last line keeps the total, which can be typed again.

Importing the same statement again, or an overlapping one, normally adds only what's new. If an
earlier version misread a very wide number on a detailed statement, reading the statement again
can offer a transaction you already imported as new, or ask about it as a possible duplicate.
Before you import, look for a saved copy in **Activities** by its fund and date, and check the PDF
to confirm that it and its cash came from that statement row. If they did, unlink any linked
transfer first, then delete the saved copy and its cash, including a bank account transfer the
add-on created, and read the statement again. Importing the transaction as well would count it
twice. Keep any row from your bank statement.

Each activity carries an ID made from its statement row: a hash of the folio number, the date,
the units and the amount, numbered when equal transaction rows repeat. That count keeps the
positions of rows casparser 1.4.1 read as trades and now reads as bonus units, transmission or
reversals. A bonus allotment without a payment, which no earlier version imported, has an ID of its
own that reads a blank amount and ₹0 alike: its folio number, date and units, numbered when such
allotments repeat. A transmission, which earlier versions could import only as a trade, also has
an ID of its own, the same whether the statement prints its amount or not: its folio number, date,
units and NAV. The fund isn't part of any of these IDs, since one statement can omit a fund's ISIN
or print another registrar code than another, and neither is the fund house, whose name changes
when it's renamed. Two funds' equal rows in one folio, or two fund houses' folios with the same
number and equal rows, are told apart by their order alone; another order can swap which equal
activity each matches. Transmissions in a folio on one day are told apart by their NAV too;
equal ones could swap IDs from one statement to another, so none of them is imported.
The trade, its cash and the bank account's side each have their own. Wealthfolio and the add-on
match a row with the activity imported with its ID into the same account, even after
you edit that activity, so equal transactions, such as the same purchase on one day in two folios,
each go in once. Activities without these IDs, imported by version 2.2.0 or earlier or entered by
hand, are compared with each row by their values, each with one row at most. Wealthfolio's own check
can still report an equal row as a duplicate of such an activity; if the transaction is otherwise
valid and isn't already fully matched, it's asked about as a possible duplicate, and **Import it as
another purchase** (or redemption, or cash dividend) imports it. Fully matched transactions count as
imported before and aren't offered again. Before
Wealthfolio 3.12.0, Wealthfolio's check also missed the trades of a fund that an earlier import
created. A fund whose statement starts with units needs
those units in Wealthfolio first, from an earlier statement or entered by hand, each folio's in the
account it goes to: the units are checked in each account on their own, and the account must have
exactly those before the statement starts, counting any it already has. A split or option expiry
in that history keeps them from being counted. If it's wrong, delete it in Wealthfolio; otherwise,
add this statement's transactions for the fund in that account by hand: the add-on will still leave
them out. When two of the statement's funds go to one Wealthfolio fund in one account, neither says
what that account has, as their units are counted together, unless they can't be counted at all.
The units check counts posted account history, each activity on its day in Wealthfolio's timezone
setting (UTC if none is set); splits or option expiry in that history need review.
Activities show an asset's display code, which can be changed, so rows and units go by the fund's
asset ID, or for a fund confirmed without one, by the symbol and exchange on each asset's profile.
When several assets have that symbol and exchange, the Review screen asks you to choose Change beside the
fund and pick one. If a chosen asset was deleted or its symbol, exchange or type changed, choose Change
and confirm the fund again. If its type isn't set, set it in Wealthfolio before confirming it again.

### AMFI prices

Wealthfolio can price Indian funds from AMFI, the Association of Mutual Funds in India, which
publishes each fund's daily NAV. It's off until you add it in **Settings** → **Market data**, and we
recommend adding it before your first import: a fund Wealthfolio already has, priced from Yahoo for
example, isn't switched to AMFI later without editing its asset in Wealthfolio (see below). Then the
search for a fund's ISIN, on detailed, summary and depository statements, finds AMFI's scheme as
well as Yahoo's listing. AMFI finds a fund only by its exact ISIN or AMFI scheme code, in its
current list of schemes: some closed or merged schemes aren't in it, and an ISIN listed under more
than one scheme code finds nothing.

While AMFI is off, a banner at the top of the add-on's page, "Add Indian mutual fund data
(recommended)", says so before you read a statement. Add-ons can't turn AMFI on, so its **Open
Market data settings** button opens **Settings** → **Market data**, where **Add provider** adds it.
Once that's used, **I've added AMFI: check** checks whether it's on now ("AMFI added. Funds will be
matched with it."), and **Continue without it** hides the banner until you open the page again. The
add-on also checks each time you open its page, and when its window gets the focus while AMFI isn't
on. Once a check finds AMFI on, the banner
goes, and each fund that has no choice yet is searched again as when it was first shown, so its
search finds AMFI's scheme too. The statement stays read, and the funds confirmed or left out stay
as they are. When Wealthfolio doesn't say whether AMFI is on, there's no banner.

On the Review screen, the banner gives way to a note at the top of **Questions for you** while AMFI
is off: "AMFI isn't added, so 9 funds were only searched on Yahoo Finance and need you" ("AMFI may
not be added" when Wealthfolio doesn't say), counting the open questions about funds with a printed
ISIN whose search found no AMFI result, with **Open Market data settings** and, once that's used,
**I've added AMFI: check**. When AMFI turns on, those questions are searched again and answer
themselves where AMFI's scheme is certain (below); answers already given stay. The screen then says
how many funds AMFI matched and how many questions remain, and the focus goes to the next one.
What a check found, on the form or the Review screen, shows only until a statement is read or its
review is left, even when the check answers later.

When a statement is read, or a check finds AMFI on and the funds are searched again, a fund without
a remembered choice is confirmed without a click, and saved as **Use this fund** saves it, when the
search for its printed ISIN finds exactly one AMFI
result and nothing contradicts it: AMFI's scheme, or a saved asset with AMFI selected that the search
finds by an identifier, such as AMFI mapped to the ISIN, rather than because its symbol or name
contains the ISIN; quoted in rupees; named, with no plan or option that differs from the statement's;
and no saved asset with another provider selected, or none, among the results. An asset with AMFI
selected can be confirmed even when automatic updates are off; its Review row then says **Prices
entered by hand**. Since Wealthfolio searches its own assets whether or not AMFI is on, such an asset
is confirmed this way with AMFI off too. The Review screen's Ready list says once how many funds were
matched this way, and each has **Change** on its row. Change opens its search again, which then never
confirms the fund by itself. Skipping a fund keeps it skipped for this read. The Review screen never
preselects a result. Results from Yahoo or any other provider, from the
search for a fund's name when its ISIN finds nothing or none is printed, or from a search you type,
are never confirmed this way. Neither is a fund whose search answers once the focus has been in its
question, so the question doesn't go from under you.

A saved asset with AMFI selected can also be confirmed beside one new AMFI listing. A fund's Yahoo
listing saved in Wealthfolio and switched to AMFI can appear this way. It must be the only saved
asset among the results and pass the identifier, currency, name, plan and option checks above. The
add-on reads the asset from Wealthfolio and confirms it only when AMFI is its preferred provider and
both settings in its asset editor give the printed ISIN. Set AMFI's mapping under **Market data**
and the asset's **ISIN** under **General**. The mapping alone can bring up a saved asset in the
search, even when it points to another fund. While the add-on reads the asset, the fund still counts
as being looked up and any already-open question says "Searching…". If the asset can't be read or
the check fails, Review asks you to choose. If the same check still fails on the next read, Review
asks again unless an import or save remembered your choice.

When the search for a fund's printed ISIN finds a saved asset with another preferred provider or
none, you choose which result to use. If the search also finds AMFI's new listing, the fund's question
warns that using it adds another asset when you import or save. This applies even when the results
also include a saved asset with AMFI selected. When the only saved assets have AMFI selected, the
question explains that choosing a saved asset reuses it and choosing AMFI's new listing adds an asset
when you import or save. Whenever the offered results include AMFI's new listing and a saved asset,
each saved asset says "Saved in Wealthfolio: using it reuses this asset", and each other result says
"New listing: using it adds an asset". To switch a saved asset to AMFI, edit it in Wealthfolio. Under
**Market data**, turn on **Automatic updates** if it's priced by hand, then choose AMFI as the preferred
provider and map AMFI to the fund's ISIN or scheme code. Map it to the ISIN and enter the same ISIN
under **General** to let the add-on confirm the asset automatically when the other checks pass.

### Bank account

If Wealthfolio also tracks the bank account a PAN's purchases are paid from, choose it under **Bank
account for purchases and payouts (optional)** in its box (a folio can have a different one, or
none). Purchases then transfer from that account to the funds' account, and redemptions and cash
dividend payouts transfer back to it, which Wealthfolio links, instead of each coming with a deposit or
withdrawal. Switches keep their deposit and withdrawal, since their money stays with the fund house;
mergers, gifts, transmissions, segregated portfolios' units and reinvested dividends have no cash row. The bar at the
bottom says how they go: "A. Investor's purchases transfer from Savings account, and sales and payouts
back to it: 4 use entries already there, 31 get new transfers."

If the bank account already has the debit or credit, from a bank statement import for example, the
Review screen asks about it right under the bank account it's for: "6 entries already in Savings
account look like these purchases and payouts". It lists every purchase, SIP purchase, sale or cash
dividend with the entry that may be its payment or payout: a withdrawal or deposit (or a transfer not
yet linked) within 7 days, for the transaction's amount to the paisa, with or without its stamp duty,
STT or TDS, each entry offered once, to the closest transaction. An entry made in Wealthfolio's form,
which saves the time of day too, is on its day in Wealthfolio's timezone setting (UTC if none is set),
as the units check counts it. One imported from a bank statement is on the day its row gave; edited
in the form since, it may be on either, whichever is closer. A pair starts ticked only when the
evidence is strong: it's the only entry for that transaction and the only transaction for that entry,
it's at most a day apart, and the entry's description names the fund house or says MF or mutual
fund. A bank, place or other company named with a word of the fund house's name doesn't name it:
"BANK OF BARODA" for Baroda BNP Paribas, "NAVI MUMBAI" for Navi, "BAJAJ FINANCE LTD EMI" for Bajaj
Finserv, "HDFC LIFE" for HDFC. Nor does a word many companies share, such as Capital, without the
rest of the name: "TATA CAPITAL" for WhiteOak Capital. A ticked pair's reason says what was found
("Same day · names the fund house"); every other pair says what to check ("6 days apart, and it
doesn't name a fund house: check it", "2 entries match: check it").
A fund's equal transactions are told apart as on the possible duplicates' cards: "Fictiva Liquid Fund,
folio 7712045" and "Purchase (1 of 2) · 3 Jul 2026 · ₹5,000, from Savings".
**Link 4 selected** uses the ticked entries; **Create new transfers instead** uses none. Either way,
the unlinked ones get new transfers, which would count a payment twice if an entry above is it. The
answer becomes one line with **Change answer** ("4 of 6 payments and payouts linked to entries already
in Savings account; the rest get new transfers"), and the import waits until it's given. Each box has
one question per bank account, under the box's bank choice when that's its bank, otherwise under the
first folio choice that sets it. Changing where something goes asks again only the questions whose
pairs changed.

To link one, the add-on imports the trade, adds the funds' account's side of the transfer, changes the
bank's withdrawal or deposit into a transfer and links the two. Transactions imported earlier with a
deposit or withdrawal count as already in Wealthfolio, and the add-on leaves those rows as they are.

Wealthfolio changes such an entry in other ways too, and the question says so on it before you link
it:

- In a bank account in Wealthfolio's **Spending**, changing a withdrawal or deposit into a transfer
  deletes its split across spending categories. Wealthfolio's own screens ask before deleting it, and
  such an entry, or one whose split couldn't be read, never starts ticked. Once it's linked, the
  add-on removes its spending or income category, as Wealthfolio does when it changes one into a
  linked transfer; a savings category stays. An entry that's already a transfer keeps its split and
  categories.
- Outside Spending, the add-on can't read an entry's split, and changing it into a transfer deletes
  any it has, also one saved before Spending was turned off for its account.
- In a bank account synced through Wealthfolio Connect, changing or linking an entry marks it as
  edited by you, so later corrections to it from the sync no longer change it.

Right before importing, the add-on reads the entries you linked again. If one is gone, changed, or now
needs a note the question didn't give, nothing is imported: the Review screen shows the entries as
they are now, and you choose Import again. The result names each entry whose split was deleted, whose
category was removed or couldn't be, or that the sync no longer corrects, with its amount and day as
the question gave them and its fund by the name the Review screen gives it ("The withdrawal of ₹25,000
on 4 May 2023 in Savings (NEFT FICTIVA MF), for the purchase of Fictiva Liquid Fund on 5 May 2023"),
so you can check it in Wealthfolio. These lines, the lines that say which entries changed before
Import, and a link that didn't go through, with its **Try again**, tell a fund's equal transactions
apart as their pairs do: "for the purchase (1 of 2) of Fictiva Liquid Fund, folio 7712045 on 3 Jul
2026".

### Mergers

When a fund house merges one fund into another, the statement shows the units leaving one fund and
arriving in the other. The add-on matches the two rows within one folio on one day and imports them
as a Wealthfolio fund conversion: the new fund's units keep the old units' cost and purchase dates,
nothing is sold and no cash moves. Both rows go in together or not at all. If you leave either fund
out, Wealthfolio can't import either row, or the merger lists stamp duty or another charge, which a
conversion can't carry, the import leaves out both and says why under **Not included in this import**. A switch you asked for, such as
from a Regular to a Direct plan or from Growth to IDCW, is a sale and a purchase, and is imported as
one.

Update Wealthfolio to 3.12.0 or newer on every device you sync before importing a merger: 3.11
doesn't handle conversions. If a device received a conversion while still on 3.11, after updating
it open the affected account and choose **Recalculate History**.

Version 1.2.0 and earlier imported a merger as a sale and a purchase, with a withdrawal and a
deposit. The add-on finds those four rows and lists the merger as already in Wealthfolio. Replacing
them with a conversion is up to you: delete the four rows in Wealthfolio, then read the statement
again. If Wealthfolio has only some of them, the import leaves out the merger and says how to
correct it. A conversion changed in Wealthfolio after its import isn't imported again either; delete
it there to import it as the statement has it. If the statement prints no NAV for the merger, the
add-on can't fully compare it with an earlier import. Then a matching sale or purchase, or other
unmatched cash in the funds' account on that day, leaves the merger out, and the Review screen says to
check those rows in Wealthfolio.

If you moved a conversion to an account and then archived that account, unarchive it before
reading that statement again. Wealthfolio hides archived activities from add-ons, but their groups
can still cause the whole import to fail.

### Gifts

A gift moves units from one investor's folio to another's without a sale. casparser marks the
statement's row as a gift when its description says so. The add-on imports it as a transfer of the
units at that day's NAV, with no cash:

- Units received from a folio this import doesn't include are an external transfer in. They cost
  their value on the day of the gift, and Wealthfolio counts their gains and holding period from
  that day. That's what the gift added to your portfolio, but not their cost for tax: the receiver
  takes over the giver's cost and purchase dates, which the statement doesn't show and a transfer
  can't carry.
- Units given to a folio this import doesn't include are an external transfer out. They leave at
  their cost in Wealthfolio, with no gain or loss.
- When the statement has both sides, the add-on pairs them by day, fund, opposite units and the same
  NAV, if at least one side names the other's folio and neither names a different one. In two
  Wealthfolio accounts, both go in together, and Wealthfolio links them: the receiving account keeps
  the costs and purchase dates Wealthfolio has for the giver's units. In one account the units don't
  move, so the import leaves out both. If you leave one side's folio or fund out, the other side is
  a gift on its own.

Wealthfolio links transfers in and out that it imports together in two accounts when their day,
currency, symbol and value match. It looks only at the transfers it saves in that batch. So the
import leaves out a gift that could be linked with a gift or transmission the import may send with
it, a possible duplicate included, that isn't its own other side; one Wealthfolio has already, or
one left out for a reason of its own, such as a possible entry by hand, keeps no other out. It
leaves out both sides when one can't be imported or their units or NAV don't match, and a pair
Wealthfolio has only one side of, or both sides but not linked to each other. It also leaves out a
gift with stamp duty or another charge attached, which a transfer can't carry, and one with no NAV.
When more than one gift between the same two folios on a day has the same units and NAV, the add-on
can't tell which are each other's sides and leaves them all out,
in one account too. In one account it also leaves out a gift and one the other way with opposite
units and the same NAV whose descriptions name folios that don't match. If Wealthfolio has a transfer, purchase or sale of the same units
in the same account and fund on that day at another price or with a comment, such as one entered by
hand, the import leaves the gift out and names it. For both sides in one account it says when
Wealthfolio has such a row, which changed the units' cost and purchase dates.

### Transmission

When an investor dies, the fund house moves their units to the nominee, joint holder or legal heir
without a sale. casparser marks the statement's rows as `TRANSMISSION_IN` (units received) or
`TRANSMISSION_OUT` (units passed on) when their description says "transmission", such as "Purchase
Transmission In From F. No. … On …". The statement gives the units moved, and often their value
that day, but not the previous holder's cost or purchase dates. For tax, the units keep that cost
and those dates. Wealthfolio dates each lot from the activity that adds it, so the add-on imports a
transmission the way it imports a gift, as a transfer of the units at that day's NAV, with no cash:

- Units received from a folio this import doesn't include are an external transfer in. Wealthfolio
  counts their cost, the NAV as a stand-in, and their holding period from that day, which **See
  every transaction** says. If Wealthfolio has the previous holder's units in another account, add
  a transfer out of these units there on that day, then use **Link transfer...** on either side to
  link the two. The units then keep the costs and purchase dates Wealthfolio has for them.
- Units passed on to a folio this import doesn't include are an external transfer out. They leave at
  their cost in Wealthfolio, with no gain or loss, as a transmission isn't a sale.
- When the statement has both sides, as when one email address is registered for both folios, the
  add-on pairs them as it pairs a gift's sides: same day and fund, opposite units and the same NAV,
  with at least one side's description naming the other's folio number ("F. No.", "Folio No" or
  "Folio Number") and neither naming a different one. In two Wealthfolio accounts both go in
  together and Wealthfolio links them, so the receiving account keeps the costs and purchase dates
  Wealthfolio has for the previous holder's units. In one account neither is imported. If you leave
  one side's folio or fund out, the other side is a transmission on its own.

A printed amount further from units × NAV than the units' rounding, or with the other sign, is noted
in **See every transaction**. The import leaves out a transmission with no NAV and one with stamp
duty, STT or TDS attached. It also leaves out one that Wealthfolio's import could link with another
gift or transmission the other way that the import may send with it, as for gifts, one whose other
side can't be imported, equal ones between the same two folios that can't be told apart, and, in one
account, two with matching figures whose descriptions name folios that don't match. Transmissions in a folio on one
day with the same units and NAV are left out, of one fund or several, as their row IDs could swap
from one statement to another, and so is a transmission whose row ID Wealthfolio has on a transfer
of another fund; the warnings ask you to check that day's transfers and correct them by hand. A transfer in Wealthfolio
equal to the import's row counts as imported before. One of these units on that day at another
price or with a comment, or a purchase or sale of them, entered by hand, leaves the transmission out,
and the warning names it. To add a transmission by hand, choose **Add Activity**, then **Transfer** and
**Securities**. Enter units received as an external transfer in, with a cost basis per unit such as
that day's NAV, or as a transfer from the previous holder's account if Wealthfolio tracks it. Enter
units passed on as an external transfer out; Wealthfolio takes their cost from the holding.

Add-on versions through 3.4.1 used casparser 1.4.1, which read a transmission as a purchase or a
redemption, and could import one with a payment's figures as a purchase or sale with cash. That
sale counts a gain that didn't happen, and the cash, or a transfer to or from your bank account,
didn't move. When Wealthfolio has a row saved with that import's ID, unless it's another fund's trade
(two funds' rows can share that ID), a purchase or sale or its cash
with the transmission's figures, or a purchase or sale of its units that day, at its NAV when both
have a price unless you edited it since, that the add-on saved from a row of this folio naming
transmission, the import leaves the transmission out. The warning says to check the PDF,
delete that trade and its cash only after confirming the fund and that they came from this row, and
read the statement again; unless something else keeps the transmission out, which Review then names,
it offers it for import as a transfer. Unlink a cash transfer first and keep any row from your bank statement.
When the transmission is reversed or equal to another on that day, when the trade is found only by
the description the add-on saved with it, or when another row of the statement is matched with that
trade by a row ID that changed, the warning asks you to correct the day's activities by hand instead
of reading the statement again.

A reversal that names transmission is matched with one earlier transmission in the fund's statement
section: a transmission in when it removes units, a transmission out when it adds them, with the
opposite units and amount, a blank amount counting as ₹0. A direction it names must agree with its
units. When it finds a match, the add-on leaves out both rows, and a paired transmission's other
side too, and asks you to verify them against the PDF. If Wealthfolio has the transmission, as this
version's transfer or an older version's trade, the warning says what to delete. A trade found only
by the description the add-on saved with it may be matched with another row of the statement, so
for that one the warning asks you to correct the day's activities by hand. An earlier reversal
with the opposite figures, a transmission with a charge on its day, or more than one possible match
leaves the reversal out, and its warning names the transmissions it may undo. Deleting either side
of a linked transfer deletes both, so check both folios before deleting one.

### Segregated portfolios

After a credit event, such as a bond downgraded below investment grade, a debt fund can move the
affected securities into a segregated portfolio and credit each investor one of its units for each
unit held. The statement lists the segregated portfolio as a fund of its own, and casparser marks the
rows crediting its units as `SEGREGATION`. They print units but no amount or NAV. The add-on also
reads a scheme as a segregated portfolio when its name has "Segregated Portfolio", or a dated note
such as "(Segregated - 06032020)", as AMFI names UTI's, on a statement that starts after the credit
too. A main fund's note counting its segregated portfolios, such as "(no. of segregated
portfolio-1)", doesn't make it one. Confirm the segregated portfolio's own fund on the Review screen,
in its question or through **Change**, by its ISIN or AMFI scheme code. When its ISIN finds nothing,
or none is printed, the add-on searches its name with "Segregated Portfolio" and its number, or with
the dated note's "Segregated" and date, not the main fund's name. A segregated portfolio confirmed as
the same Wealthfolio asset as a fund that isn't one is left out, with its payouts.

The add-on imports each credit as a purchase of its units with an amount of ₹0 and no cash, and
**See every transaction** marks the ₹0 as a stand-in. It sends no unit price, which Wealthfolio would save as that day's
NAV of a fund priced by hand. For tax, the units cost the main portfolio units' cost × the segregated
assets' NAV ÷ the whole portfolio's NAV just before segregation, and the main portfolio units' cost
goes down by as much (section 49(2AG) and (2AH) of the Income-tax Act, 1961; section 73(1) of the
Income-tax Act, 2025). The statement doesn't give these NAVs, and Wealthfolio can't move part of a
holding's cost to another fund, so the main fund keeps its whole cost there. Unless the segregated
assets' share is zero, each fund's cost and later gains in Wealthfolio differ from those for tax.
Wealthfolio also counts the units' holding period from the day they were credited; for tax, they're
held from when the main portfolio's units were bought. Later payouts of the segregated portfolio, such
as "Payment - Units Extinguished", are redemptions, and **See every transaction** notes that Wealthfolio counts
their gain against the units' cost there, on later statements too.

The import leaves out a credit with a nonzero amount, whose meaning isn't known, and one with stamp duty,
STT or TDS on its day, which may be its own. It also leaves out the day's new credits when Wealthfolio
has a purchase or transfer in of the fund in that account on that day that an earlier import doesn't
account for, such as one entered by hand, perhaps for several credits at once, and names it.

A reversal that removes a segregated portfolio's units, such as "Creation of units - Segregated
Portfolio-Reversed", is matched with one earlier credit of the opposite units in the same statement
section, as a bonus reversal is with an allotment: both without a payment and without a charge on
their day. When it finds a match, the add-on leaves out both rows and asks you to verify them against
the PDF, and says when Wealthfolio has the credit's ₹0 purchase from an earlier import. Otherwise it
leaves out the reversal, naming the credits it may undo. A reversal that names a switch, or adds
units back and names a sale, follows the ordinary reversal rules above. Any other reversal naming a
segregated portfolio, such as one that removes units and names a sale, is left out for you to check.

### Bonus units

casparser can label a row that adds units and says "bonus" as `BONUS`. The add-on imports an
allotment with a blank or zero amount and no attached charge as a purchase on the allotment day.
The purchase adds the printed units as a lot at ₹0, with no unit price and no cash. That reflects
the allotment's tax cost and date, so **See every transaction** shows the ₹0 without a stand-in
label. If two statements show the same allotment with a blank amount on one and ₹0 on the other,
the allotment keeps its row ID.

The import leaves out bonus rows with a nonzero amount or an attached charge. Check the PDF to see
whether it shows an allotment or a paid purchase. Use Wealthfolio's Activities grid to add a bonus
lot with a blank price and an amount of 0. The Buy form needs a positive price. Add-on versions
through 3.4.1 could import a bonus row with valid trade figures as a purchase with cash. When the
import finds a possible match for that purchase or cash by row ID or value, the warning explains how
to check it. If you confirm it came from a bonus allotment, change the purchase to ₹0 with a blank
price, clear any stamp duty it carries in its tax and charges, and remove the matching import cash. Unlink a cash transfer first and keep any row from your
bank statement. Keep the purchase and cash if the PDF shows a paid purchase.

Review also names possible hand entries in the same account and fund on that day. An unmatched
purchase or transfer in can hold a new allotment when it matches that allotment's units, the total of
the day's pending allotments, or has zero cost.

For a "Bonus Reversal" that takes units away, the add-on looks for one earlier, unpaired bonus
allotment in the fund's statement section with the opposite units. Both rows must have a blank or
zero amount and no attached charge. When it finds a match, it leaves out both rows and asks you to
verify the pair against the PDF. If it finds a saved match for the allotment, it flags a possible
earlier import. An earlier reversal with the opposite units and a blank or zero amount blocks the
match. So does an earlier, unpaired allotment with the opposite units if its row has an import
problem. A reversal that removes units and names a sale of bonus units is left out for manual review.

If the add-on cannot make a match, it leaves out the reversal. The warning can name earlier
allotments, for example when a reversal might undo part of one allotment or several allotments
together. Eligible allotments with no matched reversal can still be imported. After checking the
PDF, lower the affected units in Wealthfolio's Activities grid, keeping the dates and ₹0 amounts,
or delete a lot the reversal undoes in full. A later import can offer a deleted allotment again if
the statement lists it.

## Summary and depository statements

casparser returns holdings for these statements, including depository statements with transaction
sections. The add-on saves the holdings as a snapshot, an account's holdings and cash on the
statement's date, in Wealthfolio accounts that track holdings. Once the statement is read, one
Review screen shows, in this order:

- **Holdings on 31 Jul 2026**, the kind of statement, the investor's name as printed (or its email)
  and the file. **Use another file** goes back to choosing a file. If anything was answered,
  changed, chosen or typed, it first asks "Discard your 3 changes and choose another file?", with
  **Keep reviewing** focused. Nothing about the review is remembered until you save or finish, so
  discarding drops it all; the saved password, AMFI and earlier choices stay.
- The counts: holdings, ready, not included, and questions. The question count goes to the first
  open question. It includes the account choice under **Save to**, and says so ("14 questions: the
  account choice and 13 other questions"), as does the bar; **Questions for you** counts its own
  cards, and while the account choice is open beside them it's titled **Fund questions**, or **Other
  questions** when a card asks about something other than which fund a holding is.
- **Check these against the PDF before saving**, when casparser couldn't read part of the statement
  cleanly, as on the detailed Review screen: for example, an NSDL fund line whose NAV and value it
  couldn't read, so the line's largest amount was taken as its value. On an NSDL or CDSL statement,
  this section also shows when the holdings read for a demat account or for mutual fund folios held
  outside demat don't add up to the value read from the summary page. It gives the summary value, the
  holdings total and the difference, even when no holdings were found. Check the PDF for missing or
  misread holdings, including types the add-on can't read. casparser can rejoin a CDSL ISIN wrapped
  at a soft hyphen. If an ISIN is missing from the units table, casparser looks for one matching
  scheme code and name in the folio details. A folio number printed in both places must agree.
  Review says which ISIN was inferred or that the holding couldn't be identified and was left out.
  The add-on ships without casparser's ISIN database. Review shows each account mismatch outside
  the rounding allowance once.

  To allow for rounding, the check adds up half the last decimal place of each value, including the
  summary value, with a minimum of half a paisa each. A zero without decimal places gets half a
  paisa because casparser can use it when a value is missing or unreadable. The check counts every
  holding read, including those you leave out when saving.
- **Save to**: one Wealthfolio account that tracks holdings for all of the investor's holdings, or
  "Don't save them". The one chosen last time is preselected. Under **Save part of it to another
  account**, each folio, demat account and National Pension System (NPS) account can go to another
  account, a new one of its own, or "Don't save". Demat accounts are named by their broker, a summary
  statement's folios by their fund house and number, and an NPS account by its PRAN as printed,
  masked. Changing where something goes drops the questions and edits that only it needed. With no
  account that tracks holdings, a new one is preselected, created when you save (see
  [New accounts](#new-accounts)). Two accounts with the same name are told apart here and
  everywhere else on the screen (see [Accounts with the same name](#accounts-with-the-same-name)).
- **Questions for you**: each holding with no confirmed asset, as one card with what the statement
  prints, why it's asked, its results, and **Search by fund code** (**Search by ISIN** for shares and
  bonds, **Search by name** for NPS schemes). A share's results on the two Indian exchanges are named
  as **National Stock Exchange (NSE)** and **Bombay Stock Exchange (BSE)**. With exactly one result,
  that result has its own confirmation button (**Use this fund** for a fund, **Use this listing** for
  shares); with more, pick one and confirm it. Each fund result says whether its plan and option match
  the statement's, and one quoted in another currency than rupees says so.
  **None of these: use the price on the statement** prices it from statements (below), and **Skip
  this holding** leaves it out. An answered question becomes one line with **Change answer**.
  A card's units are those of the folios, demat accounts and PRANs being saved, and a holding the
  statement lists in more than one says how many of them they're in, each counted once: "10 shares ·
  in 1 of 2 demat accounts" when the other is set to "Don't save" or goes to an account whose
  holdings already saved for the statement's date you keep, "in 2 demat accounts" when both are
  saved, and "in 1 of 2 places on this statement" when they're of different kinds. A line printed
  with zero units, or that may have been misread (below), counts as a place but gives no units. When
  a place being saved has a line of it that may have been misread, its units are unknown, so the card
  gives neither units nor a count, and says what that line does instead: "On your statement: Fictiva
  Liquid Fund · a line may have been misread, so the import leaves its holding as it is, or doesn't
  add one". It's still asked about. When the holding's other saved places go to another account, the
  card names the accounts such lines go to: "a line going to Mutual funds may have been misread, so
  Mutual funds keeps its holding as it is, or doesn't get one". A line set to "Don't save", or going
  to an account whose holdings already saved for the statement's date you keep, isn't mentioned.

  The decisions only some imports need come up here too, a card each, only when the case happens:
  holdings already saved for the statement's date (asked first, per account), a holding the
  statement no longer lists, a folio, demat account or PRAN that now goes to another account, units
  an earlier import added of a fund tracked from its transactions, and an old asset to replace (see
  the snapshot rules below). Each has a plain heading, one line of evidence and its two answers,
  the safe one first. Nothing is preselected, so both answers look the same until you choose one,
  and saving waits for every answer. Answering a question moves the focus to the next open one
  below it, or up to the first one left open when none is left below, and the last answer to the
  bar; the card becomes one line saying what the answer did, and **Change answer** reopens it.
- **Ready to save**: every holding that will be saved, with its plan and option, where its prices
  come from (and whether it was chosen before or by you), **Change**, units, value and purchase cost.
  **Add cost** takes the total cost of the holding's units in rupees, with or without grouping commas
  (Indian or Western) and up to two decimals; anything else stays open with a hint. With more than
  five rows, only the first three, those just changed and those with something to check show, until
  **Show all**: a missing cost, a plan or option warning, a listing quoted in another currency than
  rupees, or a note, such as "The statement prints a cost for only some of its lines for this
  holding.", other than one saying that saving also saves the statement's price as a hand-priced
  holding's price. Below the `sm` width, the rows are a stacked list.
- **Kept as they are**: holdings the account keeps as it has them, with a note to check them, such as
  one that a folio the statement doesn't list added (below).
- **Not included in this save**: funds already tracked from transactions in another account
  (below), holdings you skipped, with **Change**, holdings of what's set to "Don't save", statement
  rows left out so that units aren't counted twice, with why and **Change**, and lines with no units
  or that may be misread, each with why.
- A bar that stays at the bottom: what's left before saving, or what will be saved ("Update
  **Demat** to 31 Jul 2026 with 10 holdings from this statement. Its other holdings and cash stay.",
  or "Create the Wealthfolio account **CDSL Demat** and save 10 holdings on 31 Jul 2026." for a new
  account) with what your answers do ("Fictiva Liquid Fund kept at 512.300 units"), **See the
  holdings in Demat on 31 Jul 2026 after saving**, the missing costs with **Add costs**, and **Update
  holdings** or **Save holdings**. With nothing to save, it's **Finish**, and the bar says why
  ("Nothing will be saved: every holding was skipped.", or "… every holding was skipped or is already
  tracked in Mutual funds."). Nothing to save means no statement holding is saved and every holding
  the accounts have stays as it is. When another account has something to save, the bar names each
  account that gets nothing: "The new account Mutual funds 2 won't be created: nothing ready to save
  goes into it." for a new one, "Nothing will be saved in Demat." for another. While a cost, Change or
  a new account's Rename is open, saving waits until you save or cancel it. In a narrow window it
  keeps to its first line, or one line for several accounts ("Save 21 holdings in 3 accounts on 31
  Jul 2026."), and its buttons, with the rest behind **Details** beside them, which says how many
  warnings are there.

Each account's snapshot is worked out again as you answer, from reads of Wealthfolio that are
repeated when you open the add-on's page again. A fund confirmed for a detailed statement is already
confirmed here, and a fund whose ISIN finds exactly one AMFI scheme is confirmed without a click (see
[AMFI prices](#amfi-prices)).

The add-on shows, searches and saves each name with its control characters, such as the U+0002 a CDSL
statement prints in some fund names, as spaces, for detailed statements too. A fund in a CDSL
statement's own demat account goes without the fund house's company name, "#" and short name printed
before it: "FICTIVA ASSET MGMT PVT LTD#FICTIVA MF␂ FICTIVA FLEXI CAP FUND-DIRECT PLAN-GROWTH" reads
"FICTIVA FLEXI CAP FUND-DIRECT PLAN-GROWTH", where ␂ is U+0002.

A holding that no search result fits, including when the search finds only other funds or shares,
can use the statement's prices instead. The add-on then creates an INR asset priced by hand, and the
next statement finds it again. While it's priced by hand, with the same type and in INR, the holding's
search can find it too, shown with the statement's name and "the statement's prices", and picking it there
is choosing the statement's prices. A result of another type or currency stays as listed, including its currency
warning. The asset priced from statements gets its price from the statements you import and the
prices you enter, not from market data:

- A fund or share has its ISIN as the symbol. A summary statement's fund without an ISIN goes by
  its registrar and scheme code: KFintech's `TONDG` is `MF-KFINTECH-TONDG`. A fund's type is sent
  as `MUTUALFUND`, which Wealthfolio stores as `EQUITY` like a share's. Wealthfolio 3.12.0 and newer
  classify the new asset as a mutual fund, with an asset class guessed from its name
  ([wealthfolio/wealthfolio#2408](https://github.com/wealthfolio/wealthfolio/issues/2408)); older
  versions file funds and shares alike under common stock. Check a fund's classifications on its
  asset page. Choosing the statement's prices keeps the fund confirmed for detailed imports beside this
  choice. Without one, reading a detailed statement searches for the fund again. Detailed searches leave
  out this asset while it's priced by hand. A plain fund choice saved by an older version after picking
  this asset still comes back confirmed; choose Change to search for its replacement.
- A bond, including a Sovereign Gold Bond on an NSDL statement, is a `BOND` asset with its ISIN
  as the symbol. Its cost defaults to the face value times the number of bonds when the statement
  prints a face value. CDSL demat accounts on NSDL statements print a market price instead.
  casparser returns no bonds for CDSL statements.
- An NPS scheme is one asset however many PRANs hold it; Tier I and Tier II are separate schemes.
  Statements print no scheme code, so its symbol comes from the printed name, without the words
  every scheme name repeats: "NPS TRUST- A/C SBI PENSION FUNDS PRIVATE LIMITED SCHEME E - TIER I" is
  `NPS-SBI-E-TIER-I`. Its name is the printed one, with control characters as spaces. casparser
  returns NPS holdings for CDSL statements only. An NPS account goes by its PRAN as printed
  (masked), or by the investor when none is printed.
- After saving, the add-on keeps the statement's details on the asset's metadata: as printed under
  `casStatement` (a fund's or share's name, ISIN, registrar and scheme code, as printed), and for a
  bond asset, the ISIN, maturity date, coupon rate, face value and
  coupon frequency Wealthfolio's bond fields don't have yet. A frequency Wealthfolio's bond pricer
  doesn't know, such as "On Maturity", stays only in the printed details. If you later switch the
  asset to market prices, a data source that knows the ISIN, scheme code or scheme has what it needs.
  A bond's or NPS scheme's asset found by search gets these details too; a fund's or share's doesn't.

Check each summary folio's funds against the PDF. On made-up CAMS and KFintech statements,
casparser merges identical printed folio numbers from different AMCs under the first AMC,
without a warning. A folio whose funds' ISINs name more than one fund house, from such a merge or
from fund houses merging, is still imported, but what its imports add isn't shared with the same
folio's imports from depository statements.

A summary statement's fund whose units × NAV don't give its value, to the paisa plus the units'
and NAV's rounding, is left out as possibly misread. So is a fund with units and no NAV or a value
and no units. casparser can still read an unreadable units, NAV or value cell, such as "N.A.",
as 0 without a warning. A fund whose cost, value, NAV or units was read whole from numbers printed
separately that could also be two numbers, or that takes digits from the scheme name, is left out
the same way: a scheme name ending in "1"
printed right before a cost of 1,00,000.00 can read as a cost of 11,00,000.00, just as a wide cost
printed in two pieces does, and **Check these against the PDF before saving** names the amount.
A fund is also left out if a figure may be missing leading digits, or if its Cost cell contains only digits drawn in the same piece of text as
its scheme name. A name ending in "1" beside a blank cost can read as a cost of 1. Every line
with a digits-only cost is held if the statement draws each row as one piece of text.
Check the line against the PDF. You still confirm its asset so the import can preserve the fund's
existing units, cost, price and earlier import records in the folio's account. Without such a holding, the
fund isn't added, even from another folio's line. This holds in the account the line's folio goes to;
another account gets the fund's units from the folios that go to it. Its units on the statement are
unknown, so it isn't compared with an account that tracks transactions.

A folio's fund that a Wealthfolio account tracking transactions already holds, most likely from a
detailed statement, is listed under **Already tracked in Mutual funds** and not saved, so it isn't
counted twice. **Save in both accounts** saves it anyway, with a warning and **Don't save it here**.
The statement is compared with the accounts that track transactions by itself (Not set and hidden
ones included; archived ones not, since Wealthfolio doesn't show add-ons their activities): each
holding's printed units, summed over its folios, demat accounts and PRANs, against what the posted
activities of the accounts with any for its asset add up to by the statement's date, each counted
on its day in Wealthfolio's timezone setting (UTC if none is set). A difference can mean a purchase
or redemption that wasn't imported, bonus units, a transfer, or units from a merger; **Review its
transactions in Mutual funds** opens that account in Wealthfolio. A holding with a split or option
expiry, which only Wealthfolio's portfolio engine can count, or whose activities can't be read, says
it couldn't be compared. Activities show an asset's display code, which can be changed, so a holding
goes by its asset's ID, or for a choice remembered without one, by the symbol and exchange on each
asset's profile. After saving, the result repeats how many funds weren't saved for this reason, and
the first that differs.

Wealthfolio's snapshot is the account's whole state on its date, so **See the holdings in Demat on 31
Jul 2026 after saving** shows each account's complete snapshot before anything is saved, made by these
rules:

- It starts from the account's latest snapshot on or before the statement's date; calculated
  snapshots are ignored. The statement's holdings replace their own; the account's other holdings
  and its cash carry over. A holding that an earlier import of the same folio or demat account added on or before that snapshot's date,
  and that the statement no longer lists, is asked about: "Fictiva Liquid Fund isn't on this
  statement. CDSL Demat holds 512.300 units of it, from an earlier import of Mutual fund folio
  7712045." **Keep 512.300 units** is the safe answer, and **Set it to zero on 31 Jul** removes it;
  **Why am I asked?** says that a statement can leave out a fund you still hold, for example one
  that covers only some fund houses. Nothing is preselected: earlier versions removed it by default.
  A folio, demat account or PRAN that lists nothing asks the same about each holding its earlier
  imports added, never emptying the account: its other holdings and cash stay. The question belongs
  to the folio, demat account or PRAN that recorded the holding: setting it to "Don't save", or
  moving it to another account, removes the question. If its units may also come from another
  source, or the printed identifiers can't be compared, it stays with a note to check it, under
  **Kept as they are**.
- An earlier import's record of a holding follows its asset after the asset's symbol or exchange
  changes in Wealthfolio, by the asset ID the import recorded. The snapshot then follows the other
  snapshot rules using the asset's current symbol and exchange. Another asset that now has the
  recorded symbol and exchange doesn't take over the record. Version 2.1.0 and earlier record no
  asset IDs, also when they save on another synced device: such a record follows the asset only if
  the holding's remembered choice is that asset, confirmed while it had the recorded symbol and
  exchange. Without such a choice, the snapshot may treat the asset like a holding no import added,
  and saving a kept holding can drop its record. Importing the statement's units records the
  holding under its chosen asset's current symbol and exchange, with its ID.
- A folio, demat account or PRAN you leave out keeps what its earlier imports added. When one of
  those holdings would change because the statement's other lines list it too, or no longer list
  it, its row names the left-out one. A listed holding is left out, since its lines don't count the
  left-out one's units, and one they no longer list is kept, each with a note. To update them, save
  the left-out one too. Once an import replaces or removes the holding, the left-out one's import
  record no longer lists it, so later imports don't ask again. A folio that shares one record with an
  included folio, linked through the issuer's folio number, still lists what that one imported.
- A folio, demat account or PRAN that now goes to another account takes its holdings there. In the
  account an earlier import of it put them in, a holding that it recorded adding, and that the
  statement doesn't list there, is asked about: "Mutual fund folio 7712045 now goes to Mutual funds
  (holdings). CDSL Demat holds 812.300 units of Testbridge Gilt Fund that this folio added." **Keep
  them in CDSL Demat** is the safe answer; **Remove them from CDSL Demat** removes them, so remove
  them only if all of them came from it, since imports don't record how many units each folio, demat
  account or PRAN added; the card says so under its buttons. This applies when the account is being updated. If another folio, demat account or PRAN, left
  out or not listed, may have added some of the units, or the identifiers can't be compared, the
  holding is kept with a note to correct its units in Wealthfolio. An old asset it added isn't offered
  for replacement, and a fund left out for overlap doesn't offer to remove the account's units. A
  statement row of the folios that stay replaces the account's units with theirs, which leaves out the
  moved one's share. Once an import replaces or removes a holding, the moved one's record in that
  account no longer lists it, so later imports don't ask again. A folio that shares one record with a
  folio that stays, linked through the issuer's folio number, still lists what that one imported.
  An account that no folio, demat account or PRAN on the statement goes to isn't saved, so its units
  stay; the other account's row only says it holds them too.
- A holding that an earlier import added from a folio, demat account or PRAN that the statement
  doesn't list is kept, with a note to check whether it was redeemed, sold or moved, and to correct
  its units in Wealthfolio if so: a statement can leave out a folio for other reasons, such as one requested for some
  fund houses only. When the statement's own folios, demat accounts or PRANs no longer list it, it's
  kept the same way instead of removed. An old asset such an import added isn't offered for
  replacement, and a fund left out for overlap doesn't offer to remove the account's units. Once an
  import replaces or removes the holding, that folio's record no longer lists it. The add-on finds
  these records through a hashed index, kept for each account, of the folios, demat accounts and
  PRANs each investor's imports put there. So only a statement of the same investor (the same PAN,
  or a summary statement's email or name) gets the note, and a folio last imported by version
  2.0.1 or earlier gets it only once a statement lists it again. Concurrent imports on different
  devices can overwrite each other's index additions: storage can't merge them. A lost entry gives
  no note or protection from removal until a later import lists its source again; the other snapshot
  rules apply.
- A holding the statement still lists, but that you now confirm to another asset than the one an
  earlier import of the same folio, demat account or PRAN added (AMFI's result instead of Yahoo's,
  say, or a summary statement's fund that now prints its ISIN), isn't counted twice. It's asked
  about: "Testbridge Gilt Fund is now matched to its AMFI fund. CDSL Demat holds it as …". The safe
  answer keeps the old asset for now and leaves the new one out ("The AMFI fund isn't saved, so its
  units aren't counted twice."); the other replaces the old asset with it, which the card says to
  choose only if all the old asset's units came from the folios, demat accounts or PRANs it names,
  since imports don't record how many units each added. A replacement is asked about only when the
  old asset's recorded holdings still listed can all be compared and map to one asset being saved,
  and no left-out, unlisted or moved source may have added units. A recorded holding no longer listed
  doesn't block the question. When the old asset may also hold other units, it's kept and the
  new one left out, with a note. An old asset that a possibly misread line holds back is kept as it
  is, and the new one left out the same way.
- A holding carried over from an older snapshot whose asset has a split recorded since gets a
  note: its units predate the split, so correct them in Wealthfolio after saving, and its cost
  there isn't reused. A split counts on its day in Wealthfolio's timezone setting (UTC if none is
  set), from the snapshot's date to the statement's. Splits recorded in archived accounts are
  hidden from add-ons, so those go unnoticed.
- A folio's fund that an account tracking transactions already holds is left out by default (see
  above) so it isn't counted twice. Leaving it out keeps the units the
  account already has of it unless you remove them; keeping them counts them in both accounts.
  When an earlier import of that folio recorded adding the holding for its own lines alone, it's
  asked about: "Fictiva Flexi Cap Fund is already tracked in Mutual funds. CDSL Demat also holds
  1,500.000 units of it, from an earlier import of …", with **Keep them in CDSL Demat** as the safe
  answer and **Remove them from CDSL Demat**; remove them only if all of them came from that folio,
  since imports don't record how many units each folio, demat account or PRAN added, as the card
  says under its buttons. An old asset
  that an earlier import of the folio added for the fund, now confirmed to another asset left out
  for overlap, is asked about the same way. If its units may include others,
  or no earlier import of that folio recorded the holding, they are kept with a note to check
  them in Wealthfolio. Another account holding a fund or share gets a warning.
- The cost is the one printed on the statement. Otherwise, the add-on proposes the account's average
  cost in INR for the statement's units ("from your earlier holdings"), then a bond's face value
  times its units ("from the face value"); **Edit** changes it. An existing cost in another currency
  is not reused and gets a note. A printed zero is treated as unknown. An unknown cost says "Purchase
  cost missing: gains will look too high": Wealthfolio stores it as zero and counts the holding's
  whole value as gain.
- Holdings Wealthfolio already has saved for the statement's date are asked about first, for each
  account: "CDSL Demat already has holdings saved for 31 Jul 2026. Replacing them with this statement
  changes:", then the differences, from what would be saved there ("Fictiva Balanced Advantage Fund:
  added, 1,000.000 units", "Fictiva Liquid Fund: 512.300 units now, not on this statement", "9 other
  holdings: same units"), with shares and bonds counted as such ("Fictiva Industries Ltd: 100 shares
  now, 120 on this statement"), as in the questions, the bar and **Kept as they are**; the comparison
  uses each asset's actual saved quantity, leaving out skipped, excluded and rerouted statement contributions.
  **Keep the saved ones** is the safe answer: nothing is saved in that account, and its holdings and
  their questions make way for "CDSL Demat: nothing will be saved", with **Show this statement's
  holdings**. Folios, demat accounts and PRANs that go to other accounts are still saved there. If
  one of them has funds the kept account already holds, Ready to save warns that saving them there
  too would count their units twice, with **Keep the … in CDSL Demat**, which sends them to that
  account itself; the bar and the result repeat the warning. With nothing else to save, the bar
  says "Nothing will change: you kept the holdings already saved in CDSL Demat for 31 Jul 2026."
  with **Finish**. **Replace them with this statement** saves the statement's. When the account
  already has a later snapshot, the Review screen and the bar say the save is holdings history: the
  account's current holdings still come from that later snapshot.
- Saving a snapshot makes Wealthfolio write the average cost of each holding priced by hand as its
  price on the snapshot's date. Right after saving, the add-on writes the statement's price there
  instead for each such holding included from the statement. A kept holding uses that price too
  when another imported account includes it; otherwise it keeps its latest price on or before that
  date. If neither price is available, a note warns that its average cost becomes its price.
  A statement's price that isn't positive is never saved.
  An existing quote on that date keeps its notes. A kept price also keeps the quote's other fields.
  If a snapshot fails after writing prices, the add-on still attempts price repair. Any price or
  detail it can't save is listed after the import.

Whether a holding is priced by hand comes from the snapshot being carried over, returned portfolio
holdings, pricing information in search results, and the latest readable snapshot of each archived
account when one is available. Those archived snapshots supply pricing information only, not
current overlap warnings. SDK 3.13.0 can't list every existing asset: an asset absent from these
results, including one in an archived account with no readable snapshot, can be priced by hand
without the add-on knowing, and then takes its average cost as its price on the snapshot's date.
For a statement-price or other manual-priced choice, the add-on also searches for its existing
asset and reads its profile. An existing market-priced asset keeps market pricing, even if no
account holds it. If that lookup fails for a choice that would use manual prices, saving waits
and the bar says why, with **Try again**. A known manually priced asset must also be found before saving, so its existing quote can
be kept. Holdings show an asset's display code, which can be changed, so the account's holdings and
other accounts' go by the symbol and exchange on each asset's profile, and saving waits when a
profile can't be read. Choose **Try again**.

Wealthfolio counts units added or removed between two snapshots as money put in or taken out, at
the later snapshot's prices.

## New accounts

When Wealthfolio has no account a statement can go to and there is no remembered choice for that box,
**Save to** proposes an account and preselects it:
"New: Mutual funds" for a detailed statement or a CAMS or KFintech summary statement, and "New: CDSL
Demat" or "New: NSDL Demat" for a depository statement. A family's detailed statement proposes one
for each investor, the second and later named for them ("New: Mutual funds (B. Investor)"), or for
the last four characters of their PAN when the statement prints no names ("New: Mutual funds (PAN
ending 678K)"). Wealthfolio keeps account names, so this fallback uses only the PAN's end. A folio
printed without a PAN gets one too. A folio with different PANs on Review has a new account in its
list for you to choose. Each folio, demat account and NPS account under **Save part of it to another
account** can go to a new account of its own, named after it ("New: Fictiva Mutual
Fund folio 7712045", "New: Testbridge Securities demat"); a bank account is always one Wealthfolio
has. A name another account has, in any case and even archived, gets a number ("Mutual funds 2"),
and every name fits Wealthfolio's 2 to 50 characters, shortened if it has to be.

Nothing is created until you save or import. Under the select, "New · Wealthfolio account, created
when you save · **Rename**" changes the name first: 2 to 50 characters, trimmed, and not a name
another account has or the review uses as its label, hidden and archived ones included, or one
another new account was given with Rename ("Wealthfolio already has an account named Funds. Use another name."), with the focus back on Rename once it's
saved or cancelled. While Rename is open, the bar says "Save or cancel the new
account name first." and saving waits. The account is a securities account in rupees, not the
default, that tracks holdings for a summary or depository statement and transactions for a detailed
one, with no provider link. It's created before anything is saved in it, and remembered for its
investor, PAN, folio, demat account or PRAN once it exists, so the next statement preselects it
("Chosen last time").

A new account for transactions is created only when transactions ready to import go into it. When
a fund that starts with units bought before the statement waits, and nothing ready to import goes
into its new account, its "Earlier purchases needed" line under **Not included in this import**
says "The new account Mutual funds won't be created: nothing ready to import goes into it.", and
**How to fix** says to read an earlier statement, or to create an account that tracks transactions
in Wealthfolio, add the units there as a buy with their cost and date, then read the statement
again and choose that account in **Save to**; when the statement has no transactions for the fund,
there's nothing to read again. With nothing ready to import, the bar's button is
**Finish**, which creates no account. A new account for holdings is created only when a statement
holding is saved in it: when every holding that goes there is skipped, already tracked from
transactions or left out, it isn't created, and with nothing to save in any account, the bar's
button is **Finish** here too.

When Wealthfolio has accounts that fit but none was chosen before, nothing is preselected and
choosing where to save is a question; the new account stays in the list. A remembered account that's
hidden, archived, no longer listed, tracks the wrong thing or is a credit card chosen for funds in a
detailed statement asks you to choose again. The new account stays in the list for you to choose.

If Wealthfolio doesn't create an account, nothing that needs it is saved and it isn't remembered.
Everything else is saved, and the result says, account by account, what was saved and what wasn't,
with **Try again** beside each account that didn't get its holdings or transactions ("Mutual funds
(B. Investor) couldn't be created, so B. Investor's 41 transactions weren't imported."); when nothing
else was saved, the review stays as it was, saying so. Try again creates that account if it's still
missing, and saves into one created before whose save failed, never creating a second. A transaction
that needs a missing account waits whole, with both sides of a gift or transmission between two investors' accounts
and a trade's bank transfer, so they go in together, as Wealthfolio links transfers only within one
import. Wealthfolio checks a new account's transactions once it's created, just before they're
imported: one it refuses stays out and is listed with its reason.

## Accounts with the same name

Wealthfolio lets two accounts have the same name. Wherever the Review screen names an account that
another one shares its name with (spaces and case aside, hidden and archived accounts included), it
says in brackets what tells them apart, from what Wealthfolio shows beside them under **Settings →
Accounts**: the end of the account number ("Funds (ending 4821)"), the currency ("Funds (USD)"), the
group ("Funds (Family group)") or what it tracks ("Funds (tracks transactions)"), the fewest of these
that no other account of that name has, in that order. **Save to**'s lists add the rest: "Funds
(ending 4821) · INR · Family group". When nothing tells one apart, it's numbered by its place among
the accounts of that name under **Settings → Accounts**, hidden and archived ones counted ("Funds
(account 2)"), and whenever the screen names such an account, in **Save to**'s lists or elsewhere,
a line under **Save to** says so, and that different names in Wealthfolio tell them apart. No label
reads like another account's name. The question cards and their answered lines, the bar, **Ready to
save** or **Ready to import**, **Not included**, the holdings after saving (each preview headed
"Holdings in Funds (ending 4821) on 31 Mar 2026 after saving") and the result name the account the same
way, and so do the controls' accessible names.

## Troubleshooting

Every failure says what happened and what to do next, and keeps the file, the password typed and
every answer, cost and **Change** made on the Review screen. Errors from failed Wealthfolio planning
requests go to its log file. When Wealthfolio rejects rows, its reasons stay visible.

- **That password didn't open the PDF.** Check it and read the statement again; the file stays
  chosen. "This PDF has a password. Type it and try again." means the password field was empty.
  "Your saved password didn't open this PDF. Type its password." means the password you saved is for
  other statements: it stays saved, unless you tick **Remember this password (replaces the saved
  one)**, and **Use your saved password** uses it again for the next one.
- **We couldn't read this as a CAS from CAMS, KFintech, NSDL or CDSL.** The PDF isn't a statement
  casparser reads, such as a bank statement or a contract note. A line under it says why when the
  add-on knows: the statement's date or period, or whether it's detailed or a summary, couldn't be
  found. Choose another file.
- **We couldn't finish reading this PDF.** The PDF reader, Python running on this device, didn't
  start, stopped or took too long. **Try again** starts it again and reads the same file with the
  password already typed. If it keeps happening, restart Wealthfolio.
- **Couldn't read your Wealthfolio accounts.** **Try again** reads them again, without reading the
  PDF again.
- **The search didn't work.** Wealthfolio couldn't search, and a line at the top of the Review screen
  says "Searching isn't working right now" until a search answers; funds already matched aren't
  affected. Wealthfolio 3.13.0 reports a provider that's down, such as Yahoo Finance, as finding
  nothing, so "Nothing found" can mean that too: check the connection and search again, or use the
  price on the statement.
- **We couldn't work out what will be saved. Nothing was saved.** A read of Wealthfolio's activities,
  assets, snapshots or quotes failed, so nothing was saved; **Try again** reads Wealthfolio afresh,
  keeping your answers where their evidence is unchanged and asking again where it changed. When the
  add-on knows why, such as a fund's asset that was deleted or whose symbol changed in Wealthfolio, a
  line says what to change.
- **After saving**, each account says what went in and what didn't, with **Try again** for work it can
  retry. Rows Wealthfolio rejected keep their reasons, a line for each transaction, named as the
  Review screen names it, with its amount and account: "Purchase of Fictiva Liquid Fund on 5 May
  2023, ₹24,998.75, in Mutual funds: The fund could not be created". When its rows were rejected
  for different reasons, each is listed under it with its account ("The transfer out of Savings:
  …"). Rows Wealthfolio skipped that the preview didn't expect are listed the same way.
  A price or a fund's statement details that weren't saved have **Retry saving the price** and
  **Retry saving the details**; import history that wasn't saved, which the next import uses to know
  which holdings a statement added, has **Try again**. A bank entry that wasn't linked names its
  transaction and says how far it got ("Purchase of Fictiva Liquid Fund on 5 Jan 2026: The trade and
  the fund account's transfer are in Wealthfolio; the bank entry of 5 Jan 2026 wasn't linked."), and
  **Try again**, named for the entry and its transaction, goes on from there, never adding the
  transfer twice. "Saved, but the units couldn't be checked in Wealthfolio" has **Check again**; units
  that differ list each fund by its name on the Review screen, with both numbers and a way to open
  its account. On an unfinished result, **Use another file** first asks "Leave this
  unfinished import and choose another file?", with **Stay** focused: leaving gives up any available
  retries and the answers they need, and what's already saved stays in Wealthfolio.

## What the add-on keeps

- In Wealthfolio's add-on storage, which device sync copies to your other devices: the account and
  bank account chosen for each PAN or folio, keyed by a SHA-256 hash of the PAN, or of the folio
  number and its fund house's name, and the fund confirmed for each ISIN, or for the registrar and
  scheme code of a scheme with no ISIN, including one confirmed without a click from AMFI. Leaving a
  fund out forgets the fund confirmed for it, in every folio that holds it; if Wealthfolio can't
  delete it, the add-on says so and it can come back. "Left out" itself isn't kept: the next read
  searches for the fund again, and can confirm it from AMFI again.
- A fund house renamed with its folios goes by its current name in that hash, whichever name the
  statement prints, case and spacing aside. Earlier versions hashed the name as printed, so the
  add-on also reads the hashes of the fund house's former names and the name as this statement
  prints it. A choice found only under a former name is used, with "Chosen before, when this fund
  house was IDFC Mutual Fund." under its select, and is kept under the current name once you import
  or finish the Review screen, which removes the former names' copies. If the names have different
  choices, **Save to** asks again before importing, saying what each was. The renames the add-on
  knows, each "… Mutual Fund", former name first: IIFL → 360 ONE, Birla Sun Life → Aditya Birla Sun
  Life, IDFC → Bandhan, BOI AXA → Bank of India, DSP BlackRock → DSP, Indiabulls → Groww, Religare
  Invesco → Invesco, LIC Nomura → LIC, Mahindra → Mahindra Manulife, Essel → Navi, Reliance → Nippon
  India, DHFL Pramerica → PGIM India, Escorts → quant, Union KBC → Union and YES → WhiteOak Capital.
  Mergers aren't renames, as their folios come from another fund house: Baroda and BNP Paribas into
  Baroda BNP Paribas, L&T into HSBC, Principal into Sundaram and IDBI into LIC. Hashes don't keep
  the name, so a choice can't be found under a former name the add-on doesn't know, or a spelling
  neither this list nor the current statement gives: choose that folio's account and bank account
  again. A folio number alone never joins two fund houses.
- Also in add-on storage, for summary and depository statements, once you save or finish the Review
  screen (with its answers, including funds AMFI confirmed): the account chosen for the
  statement and for each folio, demat account or NPS account, or "Don't save", keyed by a hash of the PAN, email address or investor
  name; the folio number and parsed AMC (summary) or ISIN issuer (depository); the demat account's DP and
  client IDs; or the PRAN as printed. Summary and depository folio account overrides are separate.
  The asset confirmed for a bond is kept under its ISIN, and for an NPS scheme under a hash of its symbol.
  Choosing the statement's prices keeps the fund confirmed for detailed imports beside that choice.
  A detailed import's choices, leaving the fund out included, then change only that fund. A holdings
  import's choice of another search result or leaving the holding out still replaces or forgets both;
  picking the result that says "the statement's prices" is choosing the statement's prices.
- Dated records of which holdings each holdings import added, with both their ISIN and
  registrar scheme code when available, or an NPS scheme's symbol, and the Wealthfolio asset's
  symbol, exchange and, when the import knew it, ID, keyed by a hash of the folio,
  demat account or PRAN and the Wealthfolio account. Hashed links join summary and depository records when an ISIN establishes
  the same folio number and issuer; learned links remain when a later summary omits the ISIN,
  but stop being used if it names more than one issuer.
  Importing an earlier date preserves the records for later dates.
- In Wealthfolio's secret store, only if you tick "Remember this password": the PDF password. It
  stays after the add-on is uninstalled until you choose "Forget saved password", under **Use a
  different password**.
- On the two activities of each merger's conversion, the group ID that pairs them: a SHA-256 hash of
  the Wealthfolio account, the folio number, the merger's date and the confirmed funds' symbols and
  exchanges. It stays the same when another statement omits an ISIN or prints different scheme codes.
- On each activity a detailed statement imports, its row's ID, a SHA-256 hash of the folio number
  and the row (see above), and in its metadata the folio number, the registrar, casparser's type for
  the row and the statement's description of it, with anything shaped like a PAN replaced by
  `[PAN]`.

These hashes keep PANs and folio numbers out of casual view; they don't make them secret.
PANs are few enough to brute-force. The activities' metadata has the folio numbers as printed.

Searches send the printed ISIN, the name from the statement when the ISIN finds
nothing or none is printed, or what you type, to Wealthfolio's market-data providers. Working out
what a summary or depository statement saves also searches by the symbol of each asset priced from
statements or by hand whose Wealthfolio asset ID the add-on doesn't know, such as an ISIN,
`MF-KFINTECH-TONDG` or `NPS-SBI-E-TIER-I`, and Wealthfolio sends that search to its providers too.
The PDF, its password and your PAN never leave Wealthfolio.

## Install

Download `wealthfolio-cas-importer-<version>.zip` from
[Releases](https://github.com/jay-tau/wealthfolio-cas-importer/releases). In Wealthfolio's desktop
app or its web app, 3.13.0 or newer, open **Settings** → **Add-ons**, choose **Install from file**,
pick the zip and allow the permissions it asks for.

To update it, install the new version's zip the same way. When it asks for permissions the installed
version didn't, Wealthfolio lists them for you to allow, and the release notes say which and why;
Wealthfolio's own add-on updates don't install such a version, so updating means allowing them and
installing again. Spending's `getContext` and the activities functions `searchCashActivities` and
`unassignCategory` are such permissions: the add-on uses them to say what reusing a bank entry
changes, and to remove a linked entry's spending or income category (see
[Bank account](#bank-account)). So is `create` among the accounts functions, which creates a proposed
new account when you save (see [New accounts](#new-accounts)).

Older versions refuse to install it. Wealthfolio 3.12.0's desktop app shows no message: after
**Approve & install**, the dialog closes and the add-on isn't installed.

Each release also carries the zip's SHA-256
(`sha256sum -c wealthfolio-cas-importer-<version>.zip.sha256`).
Releases that GitHub Actions built, up to v2.0.1 and from v3.3.0 on, also carry a build provenance
attestation: `gh attestation verify wealthfolio-cas-importer-<version>.zip
--repo jay-tau/wealthfolio-cas-importer`
checks that the zip was built from this repository. v2.1.0, v2.2.0, v3.0.0, v3.1.0 and v3.2.0 were
built and published without GitHub Actions, so they have none. The build is reproducible: in a fresh
git clone checked out at the release's tag, use Node 24 and pnpm 10.5.1 or a newer 10.x release as
in CI, then run `pnpm install --frozen-lockfile` and `pnpm bundle`. Leave `SOURCE_DATE_EPOCH` unset
or set it to `git log -1 --format=%ct`, the commit's time used for the zip's file dates. The bundle
fetches the runtime files pinned by `pnpm-lock.yaml`, `runtime.json` and `runtime-requirements.txt`,
and builds the same `dist/wealthfolio-cas-importer-<version>.zip`, with the same SHA-256.

## Development

Use Node 24.23.0 or a newer 24.x release and pnpm 10.5.1 or a newer 10.x release.

```bash
pnpm install
pnpm runtime          # Pyodide and the pinned wheels (runtime.json, runtime-requirements.txt) into assets/runtime/
pnpm build
pnpm lint             # TypeScript, ESLint and Ruff checks
pnpm test             # casparser under Pyodide in Node, and the mapping to Wealthfolio activities and snapshots, on the made-up statements in tests/fixtures/
pnpm test:casparser   # casparser's own tests under Pyodide, fetched from its git tag for the bundled version
pnpm bundle           # dist/wealthfolio-cas-importer-<version>.zip, checked against Wealthfolio's package limits
```

Node runs TypeScript scripts and tests directly. Write new scripts and tests in TypeScript.

`pnpm bundle` ends with `pnpm check:package`, which checks Wealthfolio's package limits: at most
50 MiB and 256 entries, and 5 MiB per file and 25 MiB uncompressed in total, not counting directories
and source maps (`.map`) for the last two limits. It also requires one `manifest.json`, at the root,
whose `main` is in the zip, and refuses every non-directory path Wealthfolio refuses, source maps
included: an empty name, a drive prefix such as `C:`, a leading `/` or `./`, a bare `.` or a `..`
segment. It also refuses any backslash, which Wealthfolio reads as `/`; the packager writes `/`.

`pnpm test:browser` runs the parser and the import page inside a copy of Wealthfolio's sandbox
(sandboxed iframe, the add-on content security policy) in Playwright's browsers, against a fake
host. Each browser runs the detailed and holdings groups on separate pages. To run just one group,
use `pnpm test:browser chromium:detailed` or `pnpm test:browser firefox:holdings`, for example.
Naming a browser alone runs both groups. With no names, Chromium also runs the two checks below
before Firefox runs its page checks. Install the browsers first with
`pnpm exec playwright-core install chromium firefox`, adding `webkit` to run WebKit. The runner
prints how long each part took.

CI runs `chromium-detailed`, `chromium-holdings`, `firefox-detailed` and `firefox-holdings` side
by side. The required checks `browser (chromium)` and `browser (firefox)` pass only when both
groups for their browser succeed. `browser (webkit)` runs both groups in one job, and
`browser (sequences-fuzz)` runs the two extra Chromium checks.

First, `tests/browser/import-sequences.ts` checks detailed and holdings imports of the same made-up
fund in orders that [Hegel](https://hegel.dev/)'s stateful testing picks, and the fake host after
each import. Its statements,
`tests/fixtures/made-up-sequence-*.json`, are parsed statements without a PDF, so these imports don't
start Python. `pnpm test:browser sequences` runs this check alone, in Chromium. It runs 15 examples of
up to 6 completed steps each, then two fixed sequences that cover both orders of the two imports. For
a longer run, set how many examples and how many steps each may have:

```bash
SEQUENCE_EXAMPLES=200 SEQUENCE_STEPS=10 pnpm test:browser sequences
```

A failing generated example prints its attempted steps in order. When Hegel confirms the failure,
it also prints a `.reproduceFailure("…")` line. Replay it with the quoted text and the original step
limit, for example:

```bash
SEQUENCE_STEPS=10 SEQUENCE_REPLAY='paste the quoted text here' pnpm test:browser sequences
```

A failing fixed sequence prints the actions it attempted. Local runs keep confirmed generated failures
in `.hegel/` and try them first next time.

Then `tests/browser/parser-fuzz.ts` gives the add-on's parser damaged copies of two made-up
statements, cut short or with bytes changed. Each must read as a statement or end in a read error.
`pnpm test:browser fuzz` runs this check alone, in Chromium; `pnpm test:browser sequences fuzz` runs
both checks as CI does.
[docs/testing.md](docs/testing.md#parser-fuzz-check) says how to run more cases and replay a failure.

To run CI's browser jobs on your own machine with [act](https://github.com/nektos/act), select a
group job by its name, or use one matrix entry for the `browser` job. Run them one at a time to
limit memory use.

```bash
act pull_request -W .github/workflows/ci.yml -j chromium-detailed
act pull_request -W .github/workflows/ci.yml -j browser --matrix browser:webkit
```

The statements in `tests/fixtures/` are made up. `make_cas.py` (detailed), `make_summary_cas.py`,
`make_nsdl_cas.py` and `make_cdsl_cas.py` write them (they need `reportlab` and `pikepdf`); their
password is `ABCDE1234F`, except `made-up-cas-no-password.pdf` (`make_cas.py --no-password`), which has
none. Never commit a real statement.

Enable the pre-commit check for this repository (it is not enabled by `pnpm install`):

```bash
git config core.hooksPath .githooks
```

The hook and scanner run from the current checkout with your user permissions. Enable them only in
trusted checkouts and inspect changes to either file before committing. If you already use hooks,
check `git config --show-origin --get core.hooksPath` first: the command above replaces that setting.
Also inspect `<git-common-dir>/hooks` (`git rev-parse --git-common-dir` gives that directory).
Preserve or restore your existing hooks; to keep their chain, call
`node scripts/check-private-files.ts --staged` from your pre-commit hook. Update any existing hook
that calls `check-private-files.mjs` to use the new name. Remove that call when switching to a
branch without the scanner. Repository-local Git configuration is shared by
linked worktrees; inspect those too before enabling it.

It checks staged Git index contents, not the working copy, and refuses symlinks and files it can't
read. Only the 12 made-up PDFs at their listed paths and SHA-256 hashes in
`scripts/check-private-files.ts` are allowed; a changed or renamed fixture is refused. It also
checks paths and contents for PAN-shaped strings outside the made-up values listed there;
`pnpm-lock.yaml` is skipped for PANs because its hashes can look like one. Other file contents
(not paths) skip only exact known harmless hashes listed in `scripts/check-private-files.ts`.
If a new harmless hash is refused, verify that it really is a hash, then add its exact value to
the list. Exact fixture PDFs are trusted as made-up; their binary bytes are not scanned for PANs. Run
`node scripts/check-private-files.ts --all` for every tracked file, or `--staged` for staged
changes (the default). Local output redacts PAN-shaped text in paths, gives content line numbers and
lists SHA-256 for rejected PDFs; `--ci` prints counts only. Keep real statements outside Git.
This is not a general PII check: it cannot catch names, folio numbers, amounts, screenshots, or
other statement formats and cannot find untracked or unstaged data. It does not scan past commits.
It misses UTF-32 text that does not start on a 4-byte boundary, for example after stray bytes in a
specially built file.
CI runs the scanner from the candidate revision; it is not an independent policy service.

### Checking real statements offline

`node scripts/check-private.ts` parses statements kept outside Git and prepares them as the add-on
does, offline and without Wealthfolio, then compares their counts with a baseline and checks them
against the import's rules. It prints only slot IDs, pass or fail, each changed count with its old
and new value, each broken rule's count, and fixed error codes. Run it from the repository root on
Linux with Node 24 or newer and `/usr/bin/bwrap`. Run `pnpm install` and `pnpm runtime` separately
to set up the runtime. `pnpm check:private` runs the same check with pnpm's own output lines.

Put the statements, their password files and a `check-private.json` directly in a directory outside
every Git worktree and outside Git's metadata. Set `CAS_PRIVATE_DIR` to that directory.

```json
[
  { "slot": "S1", "pdf": "statement.pdf", "passwordFile": "password.txt" },
  { "slot": "S2", "pdf": "holdings.pdf", "passwordFile": null }
]
```

A slot is `S` followed by one to four ASCII digits. Slots are unique, unrelated to the statements,
and stay the same from run to run. Use plain file names and reserve `check-private.json` and
`check-private-baseline.json` for the check. Each file it reads must be a regular file without
symlinks or hard links. A password file holds the exact UTF-8 password. Every character counts,
including any trailing newline. Use `null` for a PDF that has no password.

```bash
CAS_PRIVATE_DIR=/path/to/statements node scripts/check-private.ts
```

To create the first baseline, add `--update-baseline`.

A detailed statement also gets three rule counts, which must be zero in both modes, whatever the
baseline says. The check holds transactions when their scheme's rows miss its closing balance
beyond casparser's tolerance. The add-on holds them by default too.

- `rules.unheldUnbalancedSchemes` counts each section once when it misses its closing balance
  beyond that tolerance and has a transaction that isn't held.
- `rules.duplicateRowIds` counts each import row that repeats an earlier row's account and nonempty
  source record ID.
- `rules.heldTransactionsOffered` counts each held transaction once if any of its rows is offered
  for import.

All three rule counts are zero for summary and depository statements. A positive rule count fails
its slot and prints as `rules.duplicateRowIds 0 -> 1`. A baseline must have the current count keys,
including `warnings.account` for CDSL account warnings. The check counts inferred CDSL ISINs in
`warnings.other` and CDSL holdings that could not be identified in `warnings.skipped`. A baseline
with different keys fails with `error: BaselineInvalid`. To refresh it, use the same manifest, statements and
password files for both runs. Compare on the last commit that accepts the old baseline. If the
comparison passes, switch to the new commit and run `--update-baseline` once.

`--update-baseline` replaces the baseline only when every statement passes. Only comparison mode
checks ordinary counts against the old baseline. If a slot fails, the update reports
`error: BaselineNotUpdated` and keeps the old baseline. The check exits with status 1 on a broken
rule, a changed count in comparison mode or an error, such as `S2 error IncorrectPasswordError` or
`error: UnsafePath S2`. It reads the statements in a Bubblewrap sandbox without network. Its
read-only host file mounts include Node, its libraries, the code and runtime it needs, and each
statement and password file. It sets a zero core dump limit before starting the sandbox.
systemd-coredump honours that limit, but a crash handler that ignores it could still keep the
worker's memory, statements included. `pnpm test:private` tests the check and its sandbox on made-up
statements. It needs `python3` too.

## Updating casparser and Pyodide

Renovate opens one pull request, "Python runtime", for new releases of Pyodide (`package.json`),
casparser and pypdfium2 (`runtime-requirements.txt`, pinned with hashes). The wheels Pyodide builds
itself, listed in `runtime.json`, follow its version. CI then:

- downloads every file and checks its hash, failing when a release has no wheel Pyodide can load;
- checks that casparser imports only what the add-on bundles, that the bundled wheels meet each
  other's requirements, that the `casparser_isin` stub has every method casparser calls, and that
  the casparser functions the add-on patches still exist;
- parses the made-up statements, and runs casparser's own tests, under Pyodide in Node;
- builds the package and checks it against Wealthfolio's limits: 256 entries, 5 MiB per file and
  25 MiB in total;
- reads a statement in Chromium, Firefox and WebKit inside a copy of the add-on sandbox, a job per
  browser.

casparser 1.5.1 handles the CDSL ISIN lookup and places glyphs in cells for both summary and
detailed statements. `src/cas/cas_parse.py` still wraps `extract._cluster_into_lines` to mark which
PDF text operation drew each glyph. Its `cams_summary.assign_summary_cells` wrapper uses those marks
to warn when a figure joins pieces that could be two numbers or include digits from the scheme name.
It also warns if a figure could start with digits casparser placed outside its cell, or if a
digits-only cost is drawn in the same piece of text as the scheme name, such as a name's last digit
beside a blank cost. The warnings give the amount's column, folio, scheme code and
any printed ISIN. The add-on leaves those lines out as possibly misread.
A name suffix can still escape the warning if it joins the cost without reading as two numbers,
or if it is drawn in the same piece of text as the cost with no space
([#426](https://github.com/jay-tau/wealthfolio-cas-importer/issues/426)).

`tests/runtime.test.ts` checks both patches and the casparser helpers they call. Check each patch
when updating casparser. The parse tests on `made-up-cdsl-unresolved` and `made-up-summary-wide`
cover the conflicting CDSL matches and ambiguous summary amounts.

Every bump also needs `THIRD_PARTY_NOTICES.md` (and perhaps `licenses/`) brought up to date; the
tests fail until it names the new files. When casparser starts needing a package Pyodide builds,
add it to `runtime.json`.

## Releasing

Set the version in `manifest.json` and `package.json`, and move `CHANGELOG.md`'s `[Unreleased]`
entries into a `## [<version>] - YYYY-MM-DD` section. With GitHub Actions available, pushing the
tag `v<version>` then runs CI's checks and publishes the zip CI built as a GitHub release, with
its SHA-256, its build provenance and that CHANGELOG section as the notes; a `v<version>-rc.N` tag
makes a pre-release. The release stops before CI if the tag, either version or the CHANGELOG
doesn't match.

CI installs the bundled ZIP in the minimum supported and latest Wealthfolio web releases and
imports and rereads the made-up CAS. On pull requests and release runs, both import jobs verify
that their ZIP matches the one built by the `test` job. Publishing requires the minimum-version
check to pass. The latest-version check still runs on release tags and shows failures without
blocking publication.

Before tagging a release, run CI manually on `main` and check `wealthfolio-import-latest`. If it
fails, decide whether to fix the add-on first. Check the desktop app and real statements by hand.

The web check also runs weekly and on manual CI runs. On Linux, with Node 24.7 or later,
Bubblewrap and Playwright Chromium installed, verify the release archive checksum and extract
only its server directory into a fresh, empty directory. Run `pnpm bundle` and
`pnpm test:wealthfolio <extracted-server-directory>`. Bubblewrap mounts the system files, Node,
Playwright and Chromium, the package manifest, browser test, two made-up fixtures, add-on ZIP,
and the server's executable and web assets read-only. The test checks that the host home and Git
metadata are hidden before starting Wealthfolio. It uses a fresh temporary profile in a private
`/var/tmp` and a loopback-only IP network.

For v2.1.0, v2.2.0, v3.0.0, v3.1.0 and v3.2.0, GitHub Actions was unavailable. Each zip was built
with act from CI's `test` job on the merge commit, checked in Wealthfolio's Linux desktop app and
published by hand, without a pre-release or build provenance attestation. From v3.3.0 on, GitHub
Actions publishes the releases again, as above.

## License

Copyright (c) 2026 jay-tau

This add-on is free software: you can redistribute it and/or modify it under the terms of the GNU
Affero General Public License as published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version. It is distributed in the hope that it will be
useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS
FOR A PARTICULAR PURPOSE. See [LICENSE](LICENSE) for the full text.

If you modify the add-on and let users interact with it remotely over a network, prominently offer
them that version's corresponding source at no charge (AGPL §13).

Releases through v2.0.1 were released under the MIT License.

The package also carries Pyodide, casparser and the other components listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), each under its own licence.
