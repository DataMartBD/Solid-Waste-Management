// Customer-wise reports — bill collection (daily/weekly/monthly/yearly) and
// bill status (paid / partial / unpaid / overdue) for one billing month.
//
// Only strings unique to this screen live here. Settlement states reuse the
// shared status.* keys from common.js, payment methods come from
// opt.paymentMode.* and ward names from opt.ward.*, so a badge on this screen
// and the same badge on Billing can never drift apart.

export default {
  en: {
    'reportsCustomer.title': 'Household Reports',
    'reportsCustomer.subtitle': 'Bill collection and bill status, household by household',

    'reportsCustomer.tab.collection': 'Bill collection',
    'reportsCustomer.tab.status': 'Bill status',

    'reportsCustomer.mode.daily': 'Daily',
    'reportsCustomer.mode.weekly': 'Weekly',
    'reportsCustomer.mode.monthly': 'Monthly',
    'reportsCustomer.mode.yearly': 'Yearly',

    'reportsCustomer.allPeriods': 'All periods',
    'reportsCustomer.allWards': 'All wards',
    'reportsCustomer.weekLabel': 'Week {week}, {year}',
    'reportsCustomer.chip': '{label} ({count})',
    'reportsCustomer.rows': '{count} rows',
    'reportsCustomer.empty': 'No household rows for this selection.',
    'reportsCustomer.searchPlaceholder': 'Search head, holding, road or household ID…',

    'reportsCustomer.collection.title': 'Bill collection, household-wise',
    'reportsCustomer.collection.subtitle': 'Billed, received and outstanding for each household, on a {mode} basis.',
    'reportsCustomer.status.title': 'Bill status, household-wise',
    'reportsCustomer.status.subtitle': 'Every bill for {period}, settled from what was actually received.',

    'reportsCustomer.col.period': 'Period',
    'reportsCustomer.col.household': 'Holding owner',
    'reportsCustomer.col.ward': 'Ward',
    'reportsCustomer.col.holding': 'Holding',
    'reportsCustomer.col.billed': 'Billed',
    'reportsCustomer.col.received': 'Received',
    'reportsCustomer.col.outstanding': 'Outstanding',
    'reportsCustomer.col.rate': 'Collection rate',
    'reportsCustomer.col.billId': 'Bill ID',
    'reportsCustomer.col.collector': 'Collector',
    'reportsCustomer.col.state': 'Status',
    'reportsCustomer.col.method': 'Method',

    'reportsCustomer.stat.customers': 'Households',
    'reportsCustomer.stat.customersSub': '{count} rows in view',
    'reportsCustomer.stat.billed': 'Billed',
    'reportsCustomer.stat.billedSub': '{count} bills',
    'reportsCustomer.stat.received': 'Received',
    'reportsCustomer.stat.receivedSub': '{count} payments',
    'reportsCustomer.stat.outstanding': 'Outstanding',
    'reportsCustomer.stat.outstandingSub': 'Still to recover',
    'reportsCustomer.stat.rate': 'Collection rate',
    'reportsCustomer.stat.rateSub': 'Received against billed',
    'reportsCustomer.stat.bills': 'Bills',
    'reportsCustomer.stat.billsSub': 'In {period}',
    'reportsCustomer.stat.ofBills': '{count} of {total} bills',

    'reportsCustomer.export.collectionTitle': 'Bill collection by household — {mode} · {period}',
    'reportsCustomer.export.statusTitle': 'Bill status by household — {period}',
    'reportsCustomer.export.subtitle': '{count} rows · {scope}',
  },
  bn: {
    'reportsCustomer.title': 'হাউসহোল্ডভিত্তিক রিপোর্ট',
    'reportsCustomer.subtitle': 'হাউসহোল্ডস ধরে ধরে বিল আদায় ও বিলের অবস্থা',

    'reportsCustomer.tab.collection': 'বিল আদায়',
    'reportsCustomer.tab.status': 'বিলের অবস্থা',

    'reportsCustomer.mode.daily': 'দৈনিক',
    'reportsCustomer.mode.weekly': 'সাপ্তাহিক',
    'reportsCustomer.mode.monthly': 'মাসিক',
    'reportsCustomer.mode.yearly': 'বার্ষিক',

    'reportsCustomer.allPeriods': 'সব সময়কাল',
    'reportsCustomer.allWards': 'সব ওয়ার্ড',
    'reportsCustomer.weekLabel': 'সপ্তাহ {week}, {year}',
    'reportsCustomer.chip': '{label} ({count})',
    'reportsCustomer.rows': '{count}টি সারি',
    'reportsCustomer.empty': 'এই নির্বাচনে কোনো হাউসহোল্ড সারি নেই।',
    'reportsCustomer.searchPlaceholder': 'গৃহকর্তা, হোল্ডিং, সড়ক বা হাউসহোল্ডস আইডি খুঁজুন…',

    'reportsCustomer.collection.title': 'বিল আদায়, হাউসহোল্ডভিত্তিক',
    'reportsCustomer.collection.subtitle': 'প্রতিটি হাউসহোল্ডের বিলকৃত, আদায়কৃত ও বকেয়া — {mode} ভিত্তিতে।',
    'reportsCustomer.status.title': 'বিলের অবস্থা, হাউসহোল্ডভিত্তিক',
    'reportsCustomer.status.subtitle': '{period} মাসের প্রতিটি বিল, প্রকৃত আদায়ের ভিত্তিতে নির্ধারিত।',

    'reportsCustomer.col.period': 'সময়কাল',
    'reportsCustomer.col.household': 'হোল্ডিং মালিক',
    'reportsCustomer.col.ward': 'ওয়ার্ড',
    'reportsCustomer.col.holding': 'হোল্ডিং',
    'reportsCustomer.col.billed': 'বিলকৃত',
    'reportsCustomer.col.received': 'আদায়কৃত',
    'reportsCustomer.col.outstanding': 'বকেয়া',
    'reportsCustomer.col.rate': 'আদায়ের হার',
    'reportsCustomer.col.billId': 'বিল আইডি',
    'reportsCustomer.col.collector': 'কালেক্টর',
    'reportsCustomer.col.state': 'অবস্থা',
    'reportsCustomer.col.method': 'মাধ্যম',

    'reportsCustomer.stat.customers': 'হাউসহোল্ড',
    'reportsCustomer.stat.customersSub': 'দৃশ্যমান {count}টি সারি',
    'reportsCustomer.stat.billed': 'বিলকৃত',
    'reportsCustomer.stat.billedSub': '{count}টি বিল',
    'reportsCustomer.stat.received': 'আদায়কৃত',
    'reportsCustomer.stat.receivedSub': '{count}টি পেমেন্ট',
    'reportsCustomer.stat.outstanding': 'বকেয়া',
    'reportsCustomer.stat.outstandingSub': 'এখনও আদায় বাকি',
    'reportsCustomer.stat.rate': 'আদায়ের হার',
    'reportsCustomer.stat.rateSub': 'বিলকৃতের বিপরীতে আদায়',
    'reportsCustomer.stat.bills': 'বিল',
    'reportsCustomer.stat.billsSub': '{period} মাসে',
    'reportsCustomer.stat.ofBills': '{total}টির মধ্যে {count}টি বিল',

    'reportsCustomer.export.collectionTitle': 'হাউসহোল্ডভিত্তিক বিল আদায় — {mode} · {period}',
    'reportsCustomer.export.statusTitle': 'হাউসহোল্ডভিত্তিক বিলের অবস্থা — {period}',
    'reportsCustomer.export.subtitle': '{count}টি সারি · {scope}',
  },
}
