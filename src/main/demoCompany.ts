/**
 * AegisAI demo company — the business data the CEO Agent runs.
 *
 * Seeds a small, internally consistent company dataset into `<hive>/company/`
 * (sales, inventory, CRM pipeline, suppliers, teams, purchase orders) and turns
 * it into a deterministic report. The numbers are computed here, in code, never
 * by the model: the CEO Agent (typing) reads `REPORT.md`, the voice CEO calls
 * `company:report`, and both quote the same figures.
 *
 * Seeding never overwrites: agents append purchase orders, notifications and
 * decisions to these files, and a restart must not wipe that work. Only
 * `REPORT.md` is regenerated, because it is derived.
 *
 * Runs in the Electron main process; no electron import (unit-testable).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const COMPANY_DIR = 'company';

const PROFILE_MD = `# Orion Consumer Electronics Pvt. Ltd.

_Demo company run by AegisAI. All figures are fictional and in US dollars._

## Business
- Sells three smart-home products through distributors in four regions: North, South, East, West.
- Product A: Orion SmartHub (best seller). Product B: Orion SecureCam. Product C: Orion SmartPlug.

## Departments and heads
| Department | Head | Contact channel |
|---|---|---|
| Sales | Priya Mehta | sales@orion.example |
| Finance | Rahul Verma | finance@orion.example |
| Operations and Procurement | Ananya Iyer | ops@orion.example |
| Logistics | Karan Singh | logistics@orion.example |
| Marketing | Sara Khan | marketing@orion.example |
| Customer Support | Vikram Rao | support@orion.example |

## Approval policy
- Purchase orders above $50,000 need the CEO's explicit approval.
- Any payment, hiring decision, price change or message to an external customer needs the CEO's approval.
- Internal notifications to a team do not need approval.
`;

const SALES_CSV = `week_start,region,product,units,revenue_usd
2026-06-29,North,Product A,391,97750
2026-06-29,North,Product B,141,56400
2026-06-29,North,Product C,209,26125
2026-06-29,North,Product D,68,21760
2026-06-29,North,Product E,65,11700
2026-06-29,North,Product F,81,7695
2026-06-29,South,Product A,369,92250
2026-06-29,South,Product B,182,72800
2026-06-29,South,Product C,200,25000
2026-06-29,South,Product D,85,27200
2026-06-29,South,Product E,77,13860
2026-06-29,South,Product F,77,7315
2026-06-29,East,Product A,423,105750
2026-06-29,East,Product B,163,65200
2026-06-29,East,Product C,254,31750
2026-06-29,East,Product D,79,25280
2026-06-29,East,Product E,75,13500
2026-06-29,East,Product F,94,8930
2026-06-29,West,Product A,335,83750
2026-06-29,West,Product B,155,62000
2026-06-29,West,Product C,198,24750
2026-06-29,West,Product D,72,23040
2026-06-29,West,Product E,76,13680
2026-06-29,West,Product F,76,7220
2026-07-06,North,Product A,416,104000
2026-07-06,North,Product B,150,60000
2026-07-06,North,Product C,222,27750
2026-07-06,North,Product D,73,23360
2026-07-06,North,Product E,69,12420
2026-07-06,North,Product F,87,8265
2026-07-06,South,Product A,381,95250
2026-07-06,South,Product B,188,75200
2026-07-06,South,Product C,206,25750
2026-07-06,South,Product D,87,27840
2026-07-06,South,Product E,79,14220
2026-07-06,South,Product F,79,7505
2026-07-06,East,Product A,440,110000
2026-07-06,East,Product B,170,68000
2026-07-06,East,Product C,265,33125
2026-07-06,East,Product D,82,26240
2026-07-06,East,Product E,79,14220
2026-07-06,East,Product F,98,9310
2026-07-06,West,Product A,346,86500
2026-07-06,West,Product B,160,64000
2026-07-06,West,Product C,204,25500
2026-07-06,West,Product D,75,24000
2026-07-06,West,Product E,79,14220
2026-07-06,West,Product F,79,7505
2026-07-13,North,Product A,436,109000
2026-07-13,North,Product B,157,62800
2026-07-13,North,Product C,233,29125
2026-07-13,North,Product D,76,24320
2026-07-13,North,Product E,73,13140
2026-07-13,North,Product F,91,8645
2026-07-13,South,Product A,387,96750
2026-07-13,South,Product B,191,76400
2026-07-13,South,Product C,210,26250
2026-07-13,South,Product D,89,28480
2026-07-13,South,Product E,81,14580
2026-07-13,South,Product F,81,7695
2026-07-13,East,Product A,447,111750
2026-07-13,East,Product B,172,68800
2026-07-13,East,Product C,269,33625
2026-07-13,East,Product D,84,26880
2026-07-13,East,Product E,80,14400
2026-07-13,East,Product F,100,9500
2026-07-13,West,Product A,355,88750
2026-07-13,West,Product B,164,65600
2026-07-13,West,Product C,210,26250
2026-07-13,West,Product D,77,24640
2026-07-13,West,Product E,81,14580
2026-07-13,West,Product F,81,7695
2026-07-20,North,Product A,468,117000
2026-07-20,North,Product B,169,67600
2026-07-20,North,Product C,250,31250
2026-07-20,North,Product D,82,26240
2026-07-20,North,Product E,78,14040
2026-07-20,North,Product F,98,9310
2026-07-20,South,Product A,402,100500
2026-07-20,South,Product B,199,79600
2026-07-20,South,Product C,218,27250
2026-07-20,South,Product D,92,29440
2026-07-20,South,Product E,84,15120
2026-07-20,South,Product F,84,7980
2026-07-20,East,Product A,469,117250
2026-07-20,East,Product B,181,72400
2026-07-20,East,Product C,283,35375
2026-07-20,East,Product D,88,28160
2026-07-20,East,Product E,84,15120
2026-07-20,East,Product F,105,9975
2026-07-20,West,Product A,369,92250
2026-07-20,West,Product B,171,68400
2026-07-20,West,Product C,218,27250
2026-07-20,West,Product D,80,25600
2026-07-20,West,Product E,84,15120
2026-07-20,West,Product F,84,7980
2026-07-27,North,Product A,495,123750
2026-07-27,North,Product B,178,71200
2026-07-27,North,Product C,265,33125
2026-07-27,North,Product D,87,27840
2026-07-27,North,Product E,83,14940
2026-07-27,North,Product F,103,9785
2026-07-27,South,Product A,413,103250
2026-07-27,South,Product B,204,81600
2026-07-27,South,Product C,224,28000
2026-07-27,South,Product D,95,30400
2026-07-27,South,Product E,86,15480
2026-07-27,South,Product F,86,8170
2026-07-27,East,Product A,482,120500
2026-07-27,East,Product B,186,74400
2026-07-27,East,Product C,290,36250
2026-07-27,East,Product D,90,28800
2026-07-27,East,Product E,86,15480
2026-07-27,East,Product F,108,10260
2026-07-27,West,Product A,382,95500
2026-07-27,West,Product B,177,70800
2026-07-27,West,Product C,226,28250
2026-07-27,West,Product D,83,26560
2026-07-27,West,Product E,87,15660
2026-07-27,West,Product F,87,8265
2026-08-03,North,Product A,396,99000
2026-08-03,North,Product B,142,56800
2026-08-03,North,Product C,212,26500
2026-08-03,North,Product D,69,22080
2026-08-03,North,Product E,66,11880
2026-08-03,North,Product F,82,7790
2026-08-03,South,Product A,326,81500
2026-08-03,South,Product B,161,64400
2026-08-03,South,Product C,177,22125
2026-08-03,South,Product D,75,24000
2026-08-03,South,Product E,68,12240
2026-08-03,South,Product F,68,6460
2026-08-03,East,Product A,381,95250
2026-08-03,East,Product B,147,58800
2026-08-03,East,Product C,229,28625
2026-08-03,East,Product D,71,22720
2026-08-03,East,Product E,68,12240
2026-08-03,East,Product F,85,8075
2026-08-03,West,Product A,299,74750
2026-08-03,West,Product B,139,55600
2026-08-03,West,Product C,177,22125
2026-08-03,West,Product D,65,20800
2026-08-03,West,Product E,68,12240
2026-08-03,West,Product F,68,6460
2026-08-10,North,Product A,523,130750
2026-08-10,North,Product B,188,75200
2026-08-10,North,Product C,280,35000
2026-08-10,North,Product D,91,29120
2026-08-10,North,Product E,87,15660
2026-08-10,North,Product F,109,10355
2026-08-10,South,Product A,422,105500
2026-08-10,South,Product B,209,83600
2026-08-10,South,Product C,229,28625
2026-08-10,South,Product D,97,31040
2026-08-10,South,Product E,88,15840
2026-08-10,South,Product F,88,8360
2026-08-10,East,Product A,493,123250
2026-08-10,East,Product B,190,76000
2026-08-10,East,Product C,297,37125
2026-08-10,East,Product D,92,29440
2026-08-10,East,Product E,88,15840
2026-08-10,East,Product F,110,10450
2026-08-10,West,Product A,387,96750
2026-08-10,West,Product B,180,72000
2026-08-10,West,Product C,229,28625
2026-08-10,West,Product D,84,26880
2026-08-10,West,Product E,88,15840
2026-08-10,West,Product F,88,8360
2026-08-17,North,Product A,540,135000
2026-08-17,North,Product B,194,77600
2026-08-17,North,Product C,289,36125
2026-08-17,North,Product D,94,30080
2026-08-17,North,Product E,90,16200
2026-08-17,North,Product F,112,10640
2026-08-17,South,Product A,432,108000
2026-08-17,South,Product B,213,85200
2026-08-17,South,Product C,234,29250
2026-08-17,South,Product D,99,31680
2026-08-17,South,Product E,90,16200
2026-08-17,South,Product F,90,8550
2026-08-17,East,Product A,504,126000
2026-08-17,East,Product B,194,77600
2026-08-17,East,Product C,303,37875
2026-08-17,East,Product D,94,30080
2026-08-17,East,Product E,90,16200
2026-08-17,East,Product F,112,10640
2026-08-17,West,Product A,396,99000
2026-08-17,West,Product B,184,73600
2026-08-17,West,Product C,234,29250
2026-08-17,West,Product D,86,27520
2026-08-17,West,Product E,90,16200
2026-08-17,West,Product F,90,8550
2026-08-24,North,Product A,558,139500
2026-08-24,North,Product B,201,80400
2026-08-24,North,Product C,299,37375
2026-08-24,North,Product D,98,31360
2026-08-24,North,Product E,93,16740
2026-08-24,North,Product F,116,11020
2026-08-24,South,Product A,446,111500
2026-08-24,South,Product B,220,88000
2026-08-24,South,Product C,242,30250
2026-08-24,South,Product D,102,32640
2026-08-24,South,Product E,93,16740
2026-08-24,South,Product F,93,8835
2026-08-24,East,Product A,521,130250
2026-08-24,East,Product B,201,80400
2026-08-24,East,Product C,313,39125
2026-08-24,East,Product D,98,31360
2026-08-24,East,Product E,93,16740
2026-08-24,East,Product F,116,11020
2026-08-24,West,Product A,409,102250
2026-08-24,West,Product B,190,76000
2026-08-24,West,Product C,242,30250
2026-08-24,West,Product D,88,28160
2026-08-24,West,Product E,93,16740
2026-08-24,West,Product F,93,8835
2026-08-31,North,Product A,576,144000
2026-08-31,North,Product B,207,82800
2026-08-31,North,Product C,308,38500
2026-08-31,North,Product D,101,32320
2026-08-31,North,Product E,96,17280
2026-08-31,North,Product F,120,11400
2026-08-31,South,Product A,461,115250
2026-08-31,South,Product B,228,91200
2026-08-31,South,Product C,250,31250
2026-08-31,South,Product D,106,33920
2026-08-31,South,Product E,96,17280
2026-08-31,South,Product F,96,9120
2026-08-31,East,Product A,538,134500
2026-08-31,East,Product B,207,82800
2026-08-31,East,Product C,324,40500
2026-08-31,East,Product D,101,32320
2026-08-31,East,Product E,96,17280
2026-08-31,East,Product F,120,11400
2026-08-31,West,Product A,422,105500
2026-08-31,West,Product B,196,78400
2026-08-31,West,Product C,250,31250
2026-08-31,West,Product D,91,29120
2026-08-31,West,Product E,96,17280
2026-08-31,West,Product F,96,9120
2026-09-07,North,Product A,600,150000
2026-09-07,North,Product B,216,86400
2026-09-07,North,Product C,321,40125
2026-09-07,North,Product D,105,33600
2026-09-07,North,Product E,100,18000
2026-09-07,North,Product F,125,11875
2026-09-07,South,Product A,480,120000
2026-09-07,South,Product B,237,94800
2026-09-07,South,Product C,260,32500
2026-09-07,South,Product D,110,35200
2026-09-07,South,Product E,100,18000
2026-09-07,South,Product F,100,9500
2026-09-07,East,Product A,560,140000
2026-09-07,East,Product B,216,86400
2026-09-07,East,Product C,337,42125
2026-09-07,East,Product D,105,33600
2026-09-07,East,Product E,100,18000
2026-09-07,East,Product F,125,11875
2026-09-07,West,Product A,440,110000
2026-09-07,West,Product B,204,81600
2026-09-07,West,Product C,260,32500
2026-09-07,West,Product D,95,30400
2026-09-07,West,Product E,100,18000
2026-09-07,West,Product F,100,9500
2026-09-14,North,Product A,840,210000
2026-09-14,North,Product B,287,114800
2026-09-14,North,Product C,378,47250
2026-09-14,North,Product D,135,43200
2026-09-14,North,Product E,125,22500
2026-09-14,North,Product F,150,14250
2026-09-14,South,Product A,600,150000
2026-09-14,South,Product B,254,101600
2026-09-14,South,Product C,289,36125
2026-09-14,South,Product D,120,38400
2026-09-14,South,Product E,100,18000
2026-09-14,South,Product F,125,11875
2026-09-14,East,Product A,660,165000
2026-09-14,East,Product B,232,92800
2026-09-14,East,Product C,330,41250
2026-09-14,East,Product D,110,35200
2026-09-14,East,Product E,125,22500
2026-09-14,East,Product F,150,14250
2026-09-14,West,Product A,524,131000
2026-09-14,West,Product B,215,86000
2026-09-14,West,Product C,289,36125
2026-09-14,West,Product D,100,32000
2026-09-14,West,Product E,100,18000
2026-09-14,West,Product F,125,11875
`;

const INVENTORY_CSV = `product,sku,on_hand_units,reorder_point_units,supplier,lead_time_days,unit_cost_usd,suggested_order_units
Product A,ORN-HUB-01,900,3000,Shenzhen Lumen Tech,7,120,6000
Product B,ORN-CAM-02,4200,1500,Pune Optics Ltd,10,210,2000
Product C,ORN-PLG-03,6500,2500,Chennai Circuits,5,55,5000
Product D,ORN-SPK-04,620,900,Shenzhen Lumen Tech,7,165,1800
Product E,ORN-BND-05,2400,800,Hanoi Assembly Co,12,92,1500
Product F,ORN-CBL-06,1900,1200,Chennai Circuits,5,42,2500
`;

const SUPPLIERS_CSV = `supplier,country,contact,rating,payment_terms
Shenzhen Lumen Tech,China,orders@lumentech.example,4.6,Net 30
Pune Optics Ltd,India,sales@puneoptics.example,4.3,Net 45
Chennai Circuits,India,po@chennaicircuits.example,4.8,Net 30
Hanoi Assembly Co,Vietnam,export@hanoiassembly.example,4.1,Net 60
Taipei Precision,Taiwan,sales@taipeiprecision.example,4.7,Net 30
Noida Plastics Pvt Ltd,India,orders@noidaplastics.example,3.9,Net 45
Guangzhou Pack & Print,China,hello@gzpackprint.example,4.4,Net 30
`;

const DEALS_CSV = `deal_id,customer,region,product,stage,value_usd,owner,expected_close
D-1041,Reliance Digital,North,Product A,Negotiation,185000,Priya Mehta,2026-09-30
D-1042,Croma Retail,West,Product B,Proposal,96000,Arjun Nair,2026-10-10
D-1043,Vijay Sales,North,Product C,Won,42000,Priya Mehta,2026-09-15
D-1044,Poorvika Mobiles,South,Product A,Qualified,120000,Meera Pillai,2026-10-20
D-1045,Tata Cliq,East,Product B,Negotiation,138000,Rohan Das,2026-10-01
D-1046,Sangeetha Mobiles,South,Product C,Lost,28000,Meera Pillai,2026-09-12
D-1047,Amazon Business,North,Product A,Proposal,240000,Priya Mehta,2026-10-25
D-1048,Flipkart Wholesale,East,Product A,Qualified,210000,Rohan Das,2026-11-05
D-1049,Chroma Bengaluru,South,Product D,Proposal,88000,Meera Pillai,2026-10-18
D-1050,Jio Mart,West,Product A,Negotiation,265000,Arjun Nair,2026-10-08
D-1051,Lotus Electronics,North,Product B,Qualified,74000,Priya Mehta,2026-11-12
D-1052,Girias Retail,South,Product E,Proposal,36000,Meera Pillai,2026-10-30
D-1053,Pai International,South,Product A,Negotiation,158000,Meera Pillai,2026-10-05
D-1054,Great Eastern Retail,East,Product D,Qualified,92000,Rohan Das,2026-11-20
D-1055,Aditya Vision,North,Product C,Proposal,54000,Priya Mehta,2026-10-22
D-1056,Bajaj Electronics,South,Product B,Won,112000,Meera Pillai,2026-09-11
D-1057,Reliance Digital,West,Product D,Proposal,130000,Arjun Nair,2026-11-02
D-1058,Vasanth & Co,South,Product F,Qualified,26000,Meera Pillai,2026-11-15
D-1059,Khosla Electronics,East,Product A,Negotiation,174000,Rohan Das,2026-10-14
D-1060,Sathya Agencies,South,Product C,Lost,31000,Meera Pillai,2026-09-08
D-1061,Nykaa Fashion,North,Product E,Proposal,48000,Priya Mehta,2026-11-28
D-1062,Tata Croma Online,West,Product B,Qualified,118000,Arjun Nair,2026-12-04
D-1063,Spar Hypermarket,East,Product F,Proposal,22000,Rohan Das,2026-11-18
D-1064,Metro Cash & Carry,North,Product A,Qualified,196000,Priya Mehta,2026-12-10
`;

const TICKETS_CSV = `ticket_id,customer,product,priority,status,subject
T-3301,Croma Retail,Product B,High,Open,Batch of cameras failing night-vision test
T-3302,Vijay Sales,Product C,Low,Resolved,Invoice copy request
T-3303,Reliance Digital,Product A,Medium,Open,Delivery delayed for Delhi warehouse
T-3304,Tata Cliq,Product B,Low,Open,Update product listing images
T-3305,Jio Mart,Product A,High,Open,Twelve hubs dead on arrival in Pune shipment
T-3306,Poorvika Mobiles,Product D,Medium,Open,Speaker pairing fails on Android 15
T-3307,Bajaj Electronics,Product A,Low,Resolved,GST invoice correction
T-3308,Khosla Electronics,Product C,Medium,Open,Smart plug firmware update bricks device
T-3309,Girias Retail,Product E,Low,Open,Asking for extended warranty terms
T-3310,Amazon Business,Product A,High,Open,Listing suspended pending BIS certificate copy
T-3311,Pai International,Product B,Medium,Resolved,Camera mount missing from carton
T-3312,Lotus Electronics,Product F,Low,Open,Bulk cable order packaging damaged
T-3313,Flipkart Wholesale,Product A,Medium,Open,Serial numbers do not match the invoice
T-3314,Aditya Vision,Product D,Low,Open,Request for demo units
T-3315,Great Eastern Retail,Product C,High,Open,Return pickup not collected for three weeks
T-3316,Sangeetha Mobiles,Product B,Low,Resolved,Price list for the festive season
`;

const PURCHASE_ORDERS_CSV = `po_id,date,product,sku,supplier,units,unit_cost_usd,total_usd,status,approved_by,notes
PO-2024,2026-07-10,Product A,ORN-HUB-01,Shenzhen Lumen Tech,5000,120,600000,Received,CEO,Monsoon restock
PO-2025,2026-07-24,Product B,ORN-CAM-02,Pune Optics Ltd,1800,210,378000,Received,CEO,Festive build-up
PO-2026,2026-08-05,Product E,ORN-BND-05,Hanoi Assembly Co,1500,92,138000,Received,CEO,First Hanoi order
PO-2027,2026-08-14,Product F,ORN-CBL-06,Chennai Circuits,2500,42,105000,Received,CEO,Cable restock
PO-2028,2026-08-21,Product D,ORN-SPK-04,Shenzhen Lumen Tech,1200,165,198000,Received,CEO,Speaker launch stock
PO-2029,2026-09-02,Product C,ORN-PLG-03,Chennai Circuits,3000,55,165000,Received,CEO,Routine restock
PO-2030,2026-09-09,Product B,ORN-CAM-02,Pune Optics Ltd,900,210,189000,In transit,CEO,Top-up before Diwali
PO-2031,2026-08-28,Product C,ORN-PLG-03,Chennai Circuits,4000,55,220000,Received,CEO,Quarterly restock
PO-2033,2026-09-16,Product D,ORN-SPK-04,Shenzhen Lumen Tech,1800,165,297000,Awaiting CEO approval,,Below reorder point
`;

const NOTIFICATIONS_MD = `# Team notifications

_Append one entry per notification: date, team, message, sent by._
`;

const DECISIONS_MD = `# CEO decision log

_Append one entry per decision: date, decision, reason, approved by._
`;

/** The CEO's calendar, owned by the personal assistant. JSON rather than CSV
 *  because a meeting carries notes and a status, and an agent editing one entry
 *  in a JSON array is far less likely to mangle the rest than one rewriting a
 *  line of CSV. */
const CALENDAR_JSON = JSON.stringify({
  owner: 'CEO, Orion Consumer Electronics',
  timezone: 'Asia/Kolkata',
  meetings: [
    {
      id: 'M-001', title: 'Weekly sales review', date: '2026-09-21', time: '10:00',
      durationMin: 45, with: 'Priya Mehta (Sales)', location: 'Conference room',
      notes: 'Pipeline walk-through; North region focus.', status: 'scheduled'
    },
    {
      id: 'M-002', title: 'Supplier call — Shenzhen Lumen Tech', date: '2026-09-22', time: '15:30',
      durationMin: 30, with: 'orders@lumentech.example', location: 'Phone',
      notes: 'SmartHub restock timing and the open purchase order.', status: 'scheduled'
    },
    {
      id: 'M-003', title: 'Reliance Digital — contract renewal', date: '2026-09-23', time: '11:30',
      durationMin: 60, with: 'Reliance Digital (procurement)', location: 'Mumbai office',
      notes: 'D-1041 is in negotiation at 185,000. They have an open delivery complaint (T-3303) — settle that first.',
      status: 'scheduled'
    },
    {
      id: 'M-004', title: 'Quality review — Product D pairing failures', date: '2026-09-24', time: '09:30',
      durationMin: 45, with: 'Quality team, Hanoi Assembly Co', location: 'Video call',
      notes: 'T-3306: speaker pairing fails on Android 15. Decide whether the open PO-2033 waits for a fix.',
      status: 'scheduled'
    },
    {
      id: 'M-005', title: 'Amazon Business — listing suspension', date: '2026-09-25', time: '16:00',
      durationMin: 30, with: 'Amazon Business account manager', location: 'Phone',
      notes: 'T-3310: BIS certificate copy needed. D-1047 (240,000) is blocked behind it.',
      status: 'scheduled'
    },
    {
      id: 'M-006', title: 'Festive season planning', date: '2026-09-28', time: '14:00',
      durationMin: 90, with: 'Sales and logistics leads', location: 'Conference room',
      notes: 'Diwali demand against current cover: Product A is at 2.4 days.', status: 'scheduled'
    }
  ]
}, null, 2) + '\n';

const SEED_FILES: Record<string, string> = {
  'calendar.json': CALENDAR_JSON,
  'profile.md': PROFILE_MD,
  'sales_weekly.csv': SALES_CSV,
  'inventory.csv': INVENTORY_CSV,
  'suppliers.csv': SUPPLIERS_CSV,
  'crm_deals.csv': DEALS_CSV,
  'support_tickets.csv': TICKETS_CSV,
  'purchase_orders.csv': PURCHASE_ORDERS_CSV,
  'notifications.md': NOTIFICATIONS_MD,
  'decisions.md': DECISIONS_MD
};

/**
 * What a purchase order's status means for stock that is actually coming.
 *
 * Read as a state, never as a substring search. Two real failures came out of
 * searching:
 *
 *  - a status of "supplier confirmation not received" matched a search for
 *    "received", and six thousand units vanished from on-order while the CEO
 *    was told there was nothing coming;
 *  - "Awaiting CEO approval" counted as on-order, so the CEO was told stock was
 *    on its way when it was waiting on them to approve it — the one person who
 *    could unblock it was the one being reassured.
 *
 * An order that needs a signature is not incoming stock. It is a decision.
 */
export type PoState = 'arrived' | 'cancelled' | 'needs-approval' | 'incoming';

export function poState(status: string | undefined): PoState {
  const t = (status ?? '').toLowerCase().trim();
  if (/\b(cancel|cancelled|canceled|rejected|void)\b/.test(t)) return 'cancelled';
  // Approval first: "awaiting approval" must not be read as an arrival.
  if (/\b(await|awaiting|pending|needs|requires)\b[^.]*\bapprov/.test(t) || /^draft\b/.test(t)) {
    return 'needs-approval';
  }
  // An arrival, and only when nothing negates it.
  if (/\b(received|delivered|complete|completed|closed|fulfilled)\b/.test(t)
      && !/\b(not|never|no|awaiting|pending|partially)\b[^.]{0,20}\b(received|delivered|complete|closed)\b/.test(t)) {
    return 'arrived';
  }
  return 'incoming';
}

/** Plain CSV (no quoted fields; the seed data has no commas inside values). */
function parseCsv(text: string): Record<string, string>[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return [];
  const head = lines[0].split(',').map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const cells = line.split(',');
    const row: Record<string, string> = {};
    head.forEach((h, i) => { row[h] = (cells[i] ?? '').trim(); });
    return row;
  });
}

const num = (v: string | undefined): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const pct = (now: number, prev: number): number =>
  prev > 0 ? Math.round(((now - prev) / prev) * 1000) / 10 : 0;

export interface CompanyReport {
  company: string;
  sales: {
    thisWeek: string;
    lastWeek: string;
    revenue: number;
    previousRevenue: number;
    changeUsd: number;
    changePct: number;
    byRegion: { region: string; revenue: number; previousRevenue: number; changePct: number }[];
    bestRegion: string | null;
    byProduct: { product: string; units: number; revenue: number; changePct: number }[];
  };
  inventory: {
    product: string;
    sku: string;
    onHand: number;
    reorderPoint: number;
    weeklyUnits: number;
    daysOfCover: number;
    low: boolean;
    onOrderUnits: number;
    /** Ordered on paper but still waiting on the CEO — not incoming stock. */
    awaitingApprovalUnits: number;
    supplier: string;
    suggestedOrderUnits: number;
    suggestedOrderUsd: number;
  }[];
  pipeline: {
    openDeals: number;
    openValue: number;
    byStage: { stage: string; deals: number; value: number }[];
    topOpen: { id: string; customer: string; stage: string; value: number; owner: string; expectedClose: string }[];
  };
  support: { open: number; highPriority: { id: string; customer: string; subject: string }[] };
  purchaseOrders: { id: string; date: string; product: string; units: number; total: number; status: string }[];
}

function readCompanyFile(dir: string, name: string): string {
  try { return readFileSync(join(dir, name), 'utf8'); } catch { return SEED_FILES[name] ?? ''; }
}

/** The company's raw rows, for anything that needs more than the report's
 *  summary — the watchers need every deal and ticket, not just the top three. */
export interface CompanyTables {
  sales: Record<string, string>[];
  inventory: Record<string, string>[];
  deals: Record<string, string>[];
  tickets: Record<string, string>[];
  purchaseOrders: Record<string, string>[];
  suppliers: Record<string, string>[];
}

export function readCompanyTables(hiveRoot: string): CompanyTables {
  const dir = join(hiveRoot, COMPANY_DIR);
  return {
    sales: parseCsv(readCompanyFile(dir, 'sales_weekly.csv')),
    inventory: parseCsv(readCompanyFile(dir, 'inventory.csv')),
    deals: parseCsv(readCompanyFile(dir, 'crm_deals.csv')),
    tickets: parseCsv(readCompanyFile(dir, 'support_tickets.csv')),
    purchaseOrders: parseCsv(readCompanyFile(dir, 'purchase_orders.csv')),
    suppliers: parseCsv(readCompanyFile(dir, 'suppliers.csv'))
  };
}

/** Write any missing seed file. Never overwrites. Returns the company dir. */
export function seedCompany(hiveRoot: string): string {
  const dir = join(hiveRoot, COMPANY_DIR);
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(SEED_FILES)) {
    const p = join(dir, name);
    if (!existsSync(p)) writeFileSync(p, body, 'utf8');
  }
  return dir;
}

export function buildCompanyReport(hiveRoot: string): CompanyReport {
  const dir = join(hiveRoot, COMPANY_DIR);

  const sales = parseCsv(readCompanyFile(dir, 'sales_weekly.csv'));
  const weeks = [...new Set(sales.map((r) => r.week_start))].sort();
  const thisWeek = weeks[weeks.length - 1] ?? '';
  const lastWeek = weeks[weeks.length - 2] ?? '';
  const sum = (rows: Record<string, string>[], key: string) => rows.reduce((a, r) => a + num(r[key]), 0);
  const inWeek = (w: string) => sales.filter((r) => r.week_start === w);
  const cur = inWeek(thisWeek);
  const prev = inWeek(lastWeek);
  const revenue = sum(cur, 'revenue_usd');
  const previousRevenue = sum(prev, 'revenue_usd');

  const regions = [...new Set(sales.map((r) => r.region))];
  const byRegion = regions.map((region) => {
    const now = sum(cur.filter((r) => r.region === region), 'revenue_usd');
    const before = sum(prev.filter((r) => r.region === region), 'revenue_usd');
    return { region, revenue: now, previousRevenue: before, changePct: pct(now, before) };
  }).sort((a, b) => b.revenue - a.revenue);
  // "Performed best" = largest week-on-week growth, ties broken by revenue.
  const bestRegion = [...byRegion].sort((a, b) => b.changePct - a.changePct || b.revenue - a.revenue)[0]?.region ?? null;

  const products = [...new Set(sales.map((r) => r.product))];
  const byProduct = products.map((product) => {
    const rows = cur.filter((r) => r.product === product);
    const now = sum(rows, 'revenue_usd');
    const before = sum(prev.filter((r) => r.product === product), 'revenue_usd');
    return { product, units: sum(rows, 'units'), revenue: now, changePct: pct(now, before) };
  });

  const pos = parseCsv(readCompanyFile(dir, 'purchase_orders.csv'));
  const unitsOf = (rows: Record<string, string>[]) => rows.reduce((a, p) => a + num(p.units), 0);
  const forProduct = (product: string) => pos.filter((p) => p.product === product);
  const openPo = (product: string) => unitsOf(forProduct(product).filter((p) => poState(p.status) === 'incoming'));
  const awaitingPo = (product: string) =>
    unitsOf(forProduct(product).filter((p) => poState(p.status) === 'needs-approval'));

  const inventory = parseCsv(readCompanyFile(dir, 'inventory.csv')).map((r) => {
    const weeklyUnits = byProduct.find((p) => p.product === r.product)?.units ?? 0;
    const onHand = num(r.on_hand_units);
    const reorderPoint = num(r.reorder_point_units);
    const suggestedOrderUnits = num(r.suggested_order_units);
    return {
      product: r.product,
      sku: r.sku,
      onHand,
      reorderPoint,
      weeklyUnits,
      daysOfCover: weeklyUnits > 0 ? Math.round((onHand / (weeklyUnits / 7)) * 10) / 10 : 0,
      low: onHand < reorderPoint,
      onOrderUnits: openPo(r.product),
      awaitingApprovalUnits: awaitingPo(r.product),
      supplier: r.supplier,
      suggestedOrderUnits,
      suggestedOrderUsd: suggestedOrderUnits * num(r.unit_cost_usd)
    };
  });

  const deals = parseCsv(readCompanyFile(dir, 'crm_deals.csv'));
  const open = deals.filter((d) => !/^(won|lost)$/i.test(d.stage));
  const stages = [...new Set(deals.map((d) => d.stage))];
  const pipeline = {
    openDeals: open.length,
    openValue: sum(open, 'value_usd'),
    byStage: stages.map((stage) => {
      const rows = deals.filter((d) => d.stage === stage);
      return { stage, deals: rows.length, value: sum(rows, 'value_usd') };
    }),
    topOpen: [...open].sort((a, b) => num(b.value_usd) - num(a.value_usd)).slice(0, 3).map((d) => ({
      id: d.deal_id, customer: d.customer, stage: d.stage, value: num(d.value_usd), owner: d.owner, expectedClose: d.expected_close
    }))
  };

  const tickets = parseCsv(readCompanyFile(dir, 'support_tickets.csv'));
  const openTickets = tickets.filter((t) => /open/i.test(t.status));
  const support = {
    open: openTickets.length,
    highPriority: openTickets.filter((t) => /high/i.test(t.priority)).map((t) => ({ id: t.ticket_id, customer: t.customer, subject: t.subject }))
  };

  const purchaseOrders = pos.slice(-5).reverse().map((p) => ({
    id: p.po_id, date: p.date, product: p.product, units: num(p.units), total: num(p.total_usd), status: p.status
  }));

  return {
    company: 'Orion Consumer Electronics Pvt. Ltd.',
    sales: {
      thisWeek, lastWeek, revenue, previousRevenue,
      changeUsd: revenue - previousRevenue,
      changePct: pct(revenue, previousRevenue),
      byRegion, bestRegion, byProduct
    },
    inventory,
    pipeline,
    support,
    purchaseOrders
  };
}

const usd = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;
const signed = (n: number) => `${n >= 0 ? '+' : ''}${n}%`;

/** The report as markdown, for the typing CEO Agent (`company/REPORT.md`). */
export function renderCompanyReportMd(r: CompanyReport): string {
  const s = r.sales;
  const lines = [
    `# Executive report: ${r.company}`,
    '',
    '_Generated by AegisAI from the files in this folder. Quote these figures; do not recompute them by hand._',
    '',
    `## Sales: week of ${s.thisWeek} vs week of ${s.lastWeek}`,
    `- Revenue ${usd(s.revenue)} vs ${usd(s.previousRevenue)}: ${signed(s.changePct)} (${s.changeUsd >= 0 ? '+' : '-'}${usd(Math.abs(s.changeUsd))})`,
    `- Best performing region: ${s.bestRegion ?? 'n/a'}`,
    '',
    '| Region | This week | Last week | Change |',
    '|---|---|---|---|',
    ...s.byRegion.map((x) => `| ${x.region} | ${usd(x.revenue)} | ${usd(x.previousRevenue)} | ${signed(x.changePct)} |`),
    '',
    '| Product | Units | Revenue | Change |',
    '|---|---|---|---|',
    ...s.byProduct.map((x) => `| ${x.product} | ${x.units.toLocaleString('en-US')} | ${usd(x.revenue)} | ${signed(x.changePct)} |`),
    '',
    '## Inventory',
    '| Product | On hand | Reorder point | Days of cover | On order | Status | Suggested PO |',
    '|---|---|---|---|---|---|---|',
    ...r.inventory.map((i) =>
      `| ${i.product} (${i.sku}) | ${i.onHand} | ${i.reorderPoint} | ${i.daysOfCover} | ${i.onOrderUnits} | ${i.low ? (i.onOrderUnits > 0 ? 'LOW, PO placed' : 'LOW') : 'OK'} | ${i.low && i.onOrderUnits === 0 ? `${i.suggestedOrderUnits} units from ${i.supplier}, ${usd(i.suggestedOrderUsd)}` : '-'} |`),
    '',
    '## CRM pipeline',
    `- Open deals: ${r.pipeline.openDeals}, worth ${usd(r.pipeline.openValue)}`,
    ...r.pipeline.byStage.map((b) => `- ${b.stage}: ${b.deals} deal(s), ${usd(b.value)}`),
    `- Largest open deals: ${r.pipeline.topOpen.map((d) => `${d.customer} ${usd(d.value)} (${d.stage}, ${d.owner})`).join('; ')}`,
    '',
    '## Customer support',
    `- Open tickets: ${r.support.open}`,
    ...r.support.highPriority.map((t) => `- HIGH: ${t.id} ${t.customer}: ${t.subject}`),
    '',
    '## Recent purchase orders',
    ...(r.purchaseOrders.length
      ? r.purchaseOrders.map((p) => `- ${p.id} ${p.date}: ${p.units} x ${p.product}, ${usd(p.total)} (${p.status})`)
      : ['- none']),
    ''
  ];
  return lines.join('\n');
}

/** Regenerate `company/REPORT.md` and return the report. Best-effort write. */
export function refreshCompanyReport(hiveRoot: string): CompanyReport {
  const report = buildCompanyReport(hiveRoot);
  try { writeFileSync(join(hiveRoot, COMPANY_DIR, 'REPORT.md'), renderCompanyReportMd(report), 'utf8'); } catch { /* read-only is fine */ }
  return report;
}
