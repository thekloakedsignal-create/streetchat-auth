# Money fast — sources for StreetChat RAG (loaded 2026-11-26)
# Round 14. Rose: "I need money fast" must return a VARIETY of options
# with their conditions — GR application (may already receive it, may
# have already spent the monthly allowance), gig work (depends on car,
# ID, phone, bank account), churches/funds with emergency cash.
# Categories: employment (gig work), emergency-cash (new).
# Notes: the needhelppayingbills pages are directory summaries, NOT the
# orgs' own pages — labeled as such. The Salvation Army southernusa
# "orange" page is Orange, TX (409 area code) — NOT loaded, wrong state.
# GR itself is already in the DB (benefits: "What is General Relief?",
# "How to Apply for General Relief") — no new GR source here. Gap:
# no current monthly GR amount is in the loaded text (only a stale
# $355 figure from Oct 2016, via a third-party modeling PR — not loaded).

## Gig work (requirements: car, ID, phone, bank account, background check)

- [DoorDash — Sign up to deliver in the U.S. (Dasher requirements: 21 in CA, any car/scooter/bike, license or ID, SSN for background check, smartphone, same-day pay)](https://dasher.doordash.com/en-us) — category: employment
- [Uber — Driver Requirements in the USA (Los Angeles) (23+, 1 yr driving, eligible 4-door vehicle, license, residency, insurance, background screening)](https://www.uber.com/us/en/drive/requirements/?city=los-angeles) — category: employment
- [Wonolo vs Instawork — Same-Day Gig Work Apps (requirements table: 18+, background check, work authorization, bank account, instant pay fees)](https://earnifyhub.com/blog/wonolo-vs-instawork-same-day-gig-work) — category: employment
- [JoRoute — Delivery and rideshare apps: how to start (DoorDash, Uber, Lyft, Instacart, Amazon Flex requirements table + what to have ready: license, SSN, bank account)](https://www.joroute.com/earn/delivery-apps) — category: employment

## Emergency cash — churches and funds (OC)

- [Community Action Partnership of Orange County (CAP OC) — Addressing Immediate Needs (utility assistance, ECIP emergency crisis intervention, call center 714-839-6199)](https://www.capoc.org/addressing-immediate-needs/) — category: emergency-cash
- [South County Outreach — Homeless Prevention: Rental & Utility Assistance (applications 25th–10th of month, case-by-case, funds paid to landlord/utility not to applicant)](https://www.sco-oc.org/get-help/homeless-prevention/) — category: emergency-cash
- [Share Our Selves (SOS), Costa Mesa — food bags, emergency funds, clothing and counseling (949-270-2100)](https://www.shareourselves.org/) — category: emergency-cash
- [Salvation Army Orange County assistance programs — directory summary (Emergency Family Services Offices: emergency rent/utility help if eviction or disconnection notice, one-on-one interview, very limited funds; Family Service Centers with addresses/phones)](https://www.needhelppayingbills.com/html/orange_county_salvation_army_a.html) — category: emergency-cash
- [St. Vincent de Paul Orange County assistance programs — directory summary (rent/utility help, furniture, motel vouchers; conferences help people of all faiths; St. Joachim Costa Mesa 949-574-7400)](https://www.needhelppayingbills.com/html/orange_county_st__vincent_de_p.html) — category: emergency-cash
