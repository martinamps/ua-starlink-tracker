/**
 * The state or country each airport of the picker lies in, and what people
 * write for it: "Denver, CO", "Paris, France", "Toronto ON". The picker's
 * search (airport-search.ts) reads it only for a text that finds nothing as it
 * stands, and only to check the place named before it: "Columbus, GA" finds
 * nothing, because the one Columbus held here is in Ohio.
 *
 * Every airport the search can offer stands in a row of its own
 * (tests/airport-regions.test.ts), so one added to airport-names.ts or to
 * NAMES_BEYOND_TABLE is added here too. Left out, it would only be missing
 * from such a text, never wrong in one.
 *
 * Source: OurAirports (https://ourairports.com/data/, public domain),
 * airports.csv as fetched on 2027-01-01, the iso_country and iso_region
 * columns; each US state and Canadian province was read beside the airport's
 * name, and the US ones agree with a second register (mwgg/Airports). The two
 * codes it lacks, KIV and MLH, are placed as airport-names.ts says. By hand:
 *  - an airport that serves a place across a line stands on both sides: CVG
 *    for Cincinnati, MCI for Kansas City, GEG for Coeur d'Alene, MLI for the
 *    Quad Cities, ORF for the Outer Banks, IAD and DCA, and Basel/Mulhouse.
 *    New York's Newark needs no such line (rowsInRegion);
 *  - a state or province with no airport here is an empty row, so that its
 *    code is not read as the start of another name: "DE" is not Denmark.
 * Two letters are a US state's or a Canadian province's code, never a
 * country's ("UK" and "US" aside): "CA" is California.
 *
 * Names are folded as foldPlace folds them, with "st" for "saint".
 */

export interface Region {
  names: readonly string[];
  airports: readonly string[];
}

type Row = readonly [airports: string, names: string];

// biome-ignore format: one region per line keeps the table diffable
const US_STATES: readonly Row[] = [
  ["BFM BHM HSV MGM MOB", "al, alabama"],
  ["ADK ADQ AKN ANC BET BRW CDV DLG FAI GST JNU KTN OME OTZ PSG RDB SCC SIT WRG YAK", "ak, alaska"],
  ["PHX PRC TUS", "az, arizona"],
  ["LIT XNA", "ar, arkansas"],
  ["ACV BFL BIH BUR CLD FAT LAX LGB MRY NZY OAK ONT PSP RDD SAN SBA SBP SFO SJC SMF SNA STS VCV", "ca, california"],
  ["ASE COS DEN DRO EGE GJT GUC HDN MTJ", "co, colorado"],
  ["BDL", "ct, connecticut"],
  ["", "de, delaware"],
  ["DCA IAD", "dc, district of columbia"],
  ["DJT ECP EYW FLL GNV JAX LCQ MCO MIA MLB PNS RSW SRQ TPA", "fl, florida"],
  ["ATL MCN SAV", "ga, georgia"],
  ["HNL ITO KOA LIH OGG", "hi, hawaii"],
  ["BOI GEG IDA SUN", "id, idaho"],
  ["DEC MDH MDW MLI ORD PIA RFD", "il, illinois"],
  ["BMG FWA IND LAF SBN", "in, indiana"],
  ["CID DSM FOD MCW MLI SUX", "ia, iowa"],
  ["DDC HYS IAB ICT LBL MCI MHK SLN", "ks, kansas"],
  ["CVG LEX OWB PAH SDF", "ky, kentucky"],
  ["AEX BTR LCH LFT MSY SHV", "la, louisiana"],
  ["BGR PWM", "me, maine"],
  ["BWI", "md, maryland"],
  ["ACK BOS", "ma, massachusetts"],
  ["CIU CMX DTW FNT GRR MBS PLN TVC", "mi, michigan"],
  ["DLH MSP", "mn, minnesota"],
  ["GPT HEZ JAN MEI PIB", "ms, mississippi"],
  ["COU JLN MCI MKC SGF STL", "mo, missouri"],
  ["BIL BTM BZN FCA GTF HLN MSO WYS", "mt, montana"],
  ["BFF EAR LBF LNK OMA", "ne, nebraska"],
  ["LAS RNO", "nv, nevada"],
  ["MHT", "nh, new hampshire"],
  ["EWR", "nj, new jersey"],
  ["ABQ FMN HOB ROW SAF", "nm, new mexico"],
  ["ALB BUF ITH JFK LGA ROC SWF SYR", "ny, new york"],
  ["AVL CLT GSO ILM INT ORF RDU", "nc, north carolina"],
  ["BIS DIK DVL FAR JMS MOT XWA", "nd, north dakota"],
  ["CAK CLE CMH CVG DAY", "oh, ohio"],
  ["OKC SWO TUL", "ok, oklahoma"],
  ["EUG MFR OTH PDX RDM", "or, oregon"],
  ["ABE AVP IPT JST LNS MDT PHL PIT SCE", "pa, pennsylvania"],
  ["PVD", "ri, rhode island"],
  ["CAE CHS GGE GSP HHH MYR", "sc, south carolina"],
  ["ATY FSD PIR RAP", "sd, south dakota"],
  ["BNA CHA MEM TYS", "tn, tennessee"],
  ["ABI ACT AMA AUS BRO CLL CRP DAL DFW ELP FTW HRL IAH LBB LRD MAF MFE SAT VCT", "tx, texas"],
  ["CNY SGU SLC", "ut, utah"],
  ["BTV", "vt, vermont"],
  ["CHO DCA IAD LYH ORF RIC ROA", "va, virginia"],
  ["ALW BFI BLI EAT GEG PAE PSC PUW SEA YKM", "wa, washington"],
  ["CKB CRW MGW", "wv, west virginia"],
  ["ATW EAU GRB MKE MSN RHI", "wi, wisconsin"],
  ["COD CPR CYS GCC JAC LAR RIW RKS SHR", "wy, wyoming"],
  ["PPG", "as, american samoa"],
  ["GUM", "gu, guam"],
  ["SPN", "mp, northern mariana islands"],
  ["BQN SJU", "pr, puerto rico"],
  ["STT STX", "vi, usvi, us virgin islands, virgin islands"],
];

// biome-ignore format: one region per line keeps the table diffable
const PROVINCES: readonly Row[] = [
  ["YEG YYC", "ab, alberta"],
  ["YLW YVR YYJ", "bc, british columbia"],
  ["YWG", "mb, manitoba"],
  ["", "nb, new brunswick"],
  ["", "nl, newfoundland and labrador, newfoundland"],
  ["YHZ", "ns, nova scotia"],
  ["YOW YQG YYZ", "on, ontario"],
  ["", "pe, pei, prince edward island"],
  ["YQB YUL", "qc, quebec"],
  ["YQR", "sk, saskatchewan"],
];

// biome-ignore format: one region per line keeps the table diffable
const UK_NATIONS: readonly Row[] = [
  ["BHX FAB LGW LHR MAN NCL STN", "england"],
  ["EDI GLA", "scotland"],
  ["", "northern ireland"],
  ["", "wales"],
];

// biome-ignore format: one region per line keeps the table diffable
const COUNTRIES: readonly Row[] = [
  ["TIA", "albania"],
  ["ALG ORN", "algeria"],
  ["NBJ", "angola"],
  ["ANU", "antigua and barbuda"],
  ["EZE", "argentina"],
  ["EVN", "armenia"],
  ["AUA", "aruba"],
  ["ADL BNE CBR MEL PER SYD", "australia"],
  ["VIE", "austria"],
  ["GYD", "azerbaijan"],
  ["ELH MHH NAS", "bahamas, the bahamas"],
  ["BAH", "bahrain"],
  ["DAC", "bangladesh"],
  ["BGI", "barbados"],
  ["BRU", "belgium"],
  ["BZE", "belize"],
  ["COO", "benin"],
  ["BDA", "bermuda"],
  ["BON", "bonaire, caribbean netherlands"],
  ["BEL FOR GIG GRU REC SSA", "brazil"],
  ["SOF", "bulgaria"],
  ["OUA", "burkina faso"],
  ["KTI", "cambodia"],
  ["DLA NSI", "cameroon"],
  ["RAI SID", "cape verde, cabo verde"],
  ["GCM", "cayman islands"],
  ["BGF", "central african republic"],
  ["NDJ", "chad"],
  ["SCL", "chile"],
  ["CAN CKG HGH PEK PKX PVG TFU XMN", "china"],
  ["BOG CTG MDE", "colombia"],
  ["RAR", "cook islands"],
  ["LIR SJO", "costa rica"],
  ["DBV SPU ZAG", "croatia"],
  ["HAV", "cuba"],
  ["CUR", "curacao"],
  ["LCA", "cyprus"],
  ["PRG", "czech republic, czechia"],
  ["FIH", "democratic republic of the congo, dr congo, congo"],
  ["BLL CPH", "denmark"],
  ["DOM", "dominica"],
  ["POP PUJ SDQ STI", "dominican republic"],
  ["UIO", "ecuador"],
  ["CAI", "egypt"],
  ["SAL", "el salvador"],
  ["SSG", "equatorial guinea"],
  ["TLL", "estonia"],
  ["ADD", "ethiopia"],
  ["HEL", "finland"],
  ["AJA BES BIA BIQ BOD BSL CDG CFE CFR CLY CMF FSC LDE LIL LRH LYS MLH MPL MRS NCE NTE ORY PGF PUF RNS SXB TLN TLS", "france"],
  ["CAY", "french guiana"],
  ["PPT", "french polynesia"],
  ["LBV", "gabon"],
  ["TBS", "georgia"],
  ["BER DUS FRA HAJ HAM MUC NUE STR XFW", "germany"],
  ["ACC", "ghana"],
  ["ATH HER JMK JTR SKG", "greece"],
  ["GOH", "greenland"],
  ["PTP", "guadeloupe"],
  ["GUA", "guatemala"],
  ["CKY", "guinea"],
  ["GEO", "guyana"],
  ["PAP", "haiti"],
  ["RTB SAP XPL", "honduras"],
  ["HKG", "hong kong"],
  ["BUD", "hungary"],
  ["KEF", "iceland"],
  ["AMD ATQ BLR BOM CCU COK DEL GOX HYD MAA TRV", "india"],
  ["CGK DPS", "indonesia"],
  ["BGW BSR", "iraq"],
  ["DUB ORK SNN", "ireland, republic of ireland"],
  ["TLV", "israel"],
  ["BLQ BRI CAG CTA FCO FLR GOA LIN MXP NAP OLB PMO TRN VCE", "italy"],
  ["ABJ", "ivory coast, cote divoire"],
  ["KIN MBJ", "jamaica"],
  ["HND KIX NGO NRT", "japan"],
  ["AMM", "jordan"],
  ["ALA", "kazakhstan"],
  ["NBO", "kenya"],
  ["KWI", "kuwait"],
  ["RIX", "latvia"],
  ["BEY", "lebanon"],
  ["VNO", "lithuania"],
  ["LUX", "luxembourg"],
  ["TNR", "madagascar"],
  ["KUL", "malaysia"],
  ["MLE", "maldives"],
  ["BKO", "mali"],
  ["MLA", "malta"],
  ["KWA MAJ", "marshall islands"],
  ["FDF", "martinique"],
  ["NKC", "mauritania"],
  ["MRU", "mauritius"],
  ["ACA AGU BJX CUN CZM GDL HMO LAP LTO MEX MID MLM MTY MZT OAX PBC PVR PXM QRO SJD SLP TAM TGZ TIJ TPQ TQO VER ZIH ZLO", "mexico"],
  ["KSA PNI TKK YAP", "micronesia"],
  ["KIV", "moldova"],
  ["UBN", "mongolia"],
  ["CMN RAK RBA", "morocco"],
  ["MPM", "mozambique"],
  ["KTM", "nepal"],
  ["AMS", "netherlands, the netherlands, holland"],
  ["AKL CHC", "new zealand"],
  ["MGA", "nicaragua"],
  ["NIM", "niger"],
  ["ABV LOS PHC", "nigeria"],
  ["OSL", "norway"],
  ["MCT", "oman"],
  ["ISB KHI LHE MUX PEW SKT", "pakistan"],
  ["ROR", "palau"],
  ["PTY", "panama"],
  ["LIM", "peru"],
  ["CEB CRK DVO MNL", "philippines, the philippines"],
  ["KRK WAW", "poland"],
  ["FAO FNC LIS OPO PDL SMA", "portugal"],
  ["DOH", "qatar"],
  ["BZV PNR", "republic of the congo, congo"],
  ["RUN", "reunion"],
  ["OTP", "romania"],
  ["SVO", "russia"],
  ["DMM JED MED RUH", "saudi arabia"],
  ["DSS", "senegal"],
  ["BEG", "serbia"],
  ["SEZ", "seychelles"],
  ["SIN", "singapore"],
  ["SXM", "sint maarten, st maarten, st martin"],
  ["LJU", "slovenia"],
  ["CPT DUR JNB", "south africa"],
  ["ICN", "south korea, korea"],
  ["AGP BCN BIO IBZ MAD PMI SCQ SVQ TEV VLC", "spain"],
  ["CMB", "sri lanka"],
  ["SKB", "st kitts and nevis, st kitts"],
  ["UVF", "st lucia"],
  ["PZU", "sudan"],
  ["ARN GOT", "sweden"],
  ["BSL GVA MLH ZRH", "switzerland"],
  ["DAM", "syria"],
  ["KHH TPE", "taiwan"],
  ["DAR JRO ZNZ", "tanzania"],
  ["BKK HKT", "thailand"],
  ["LFW", "togo"],
  ["POS", "trinidad and tobago, trinidad"],
  ["TUN", "tunisia"],
  ["ESB IST", "turkey, turkiye"],
  ["PLS", "turks and caicos islands, turks and caicos"],
  ["EBB", "uganda"],
  ["AUH DXB", "united arab emirates, uae"],
  ["MVD", "uruguay"],
  ["TAS", "uzbekistan"],
  ["CCS", "venezuela"],
  ["HAN SGN", "vietnam, viet nam"],
  ["LUN", "zambia"],
  ["HRE", "zimbabwe"],
];

const split = (text: string, by: string): string[] => (text ? text.split(by) : []);
const region = ([airports, names]: Row): Region => ({
  names: names.split(", "),
  airports: split(airports, " "),
});
/** A country written in parts is all of them: "Honolulu, USA", "London, UK". */
const whole = (names: string, parts: readonly Row[]): Region => ({
  names: names.split(", "),
  airports: [...new Set(parts.flatMap(([airports]) => split(airports, " ")))],
});

export const REGIONS: readonly Region[] = [
  ...[...US_STATES, ...PROVINCES, ...UK_NATIONS, ...COUNTRIES].map(region),
  whole("us, usa, united states, united states of america", US_STATES),
  whole("canada", PROVINCES),
  whole("uk, united kingdom, great britain", UK_NATIONS),
];
