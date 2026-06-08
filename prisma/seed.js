// // prisma/seed.ts
// import { PrismaClient } from "@prisma/client";
// import { iso6393 } from "iso-639-3";
// import { isRtlLang } from "rtl-detect";

// const prisma = new PrismaClient();

// async function main() {
//   const languages = iso6393
//     .filter((lang) => lang.iso6391) // only keep langs with a BCP 47 code
//     .map((lang) => ({
//       code: lang.iso6391!,
//       nameEnglish: lang.name,
//       nameNative: lang.name, // iso-639-3 doesn't have native names
//       rtl: isRtlLang(lang.iso6391!) ?? false,
//       isSupported: true,
//     }));

//   await prisma.language.createMany({
//     data: languages,
//     skipDuplicates: true,
//   });

//   console.log(`Seeded ${languages.length} languages`);
// }

// main().finally(() => prisma.$disconnect());

import { PrismaClient } from "@prisma/client";
import { iso6393 } from "iso-639-3";
import { isRtlLang } from "rtl-detect";
import worldCountries from "world-countries";

const prisma = new PrismaClient();

// Explicit priority: iso639-3 code → preferred cca3 country code
const priorityCountry = {
  eng: "GBR",
  fra: "FRA",
  deu: "DEU",
  spa: "ESP",
  por: "PRT",
  ita: "ITA",
  nld: "NLD",
  rus: "RUS",
  zho: "CHN",
  jpn: "JPN",
  kor: "KOR",
  ara: "SAU",
  hin: "IND",
  ben: "BGD",
  tur: "TUR",
  pol: "POL",
  swe: "SWE",
  dan: "DNK",
  fin: "FIN",
  nor: "NOR",
  ces: "CZE",
  hun: "HUN",
  ron: "ROU",
  ell: "GRC",
  heb: "ISR",
  fas: "IRN",
  ukr: "UKR",
  vie: "VNM",
  tha: "THA",
  ind: "IDN",
  msa: "MYS",
  swa: "KEN",
  yor: "NGA",
  ibo: "NGA",
  hau: "NGA",
  amh: "ETH",
  urd: "PAK",
  pan: "IND",
  guj: "IND",
  tam: "IND",
  tel: "IND",
  kan: "IND",
  mal: "IND",
  sin: "LKA",
  mya: "MMR",
  khm: "KHM",
  lao: "LAO",
  kat: "GEO",
  hye: "ARM",
  aze: "AZE",
  kaz: "KAZ",
  uzb: "UZB",
  mon: "MNG",
  sqi: "ALB",
  srp: "SRB",
  hrv: "HRV",
  slk: "SVK",
  slv: "SVN",
  lit: "LTU",
  lav: "LVA",
  est: "EST",
  bul: "BGR",
  mkd: "MKD",
  bel: "BLR",
  afr: "ZAF",
  zul: "ZAF",
  xho: "ZAF",
  som: "SOM",
  kin: "RWA",
  mlg: "MDG",
};

const countryByCode = Object.fromEntries(
  worldCountries.map((c) => [c.cca3, c]),
);

const languageMetaMap = {};

// Pass 1 — use explicitly prioritized country
for (const [iso3Code, cca3] of Object.entries(priorityCountry)) {
  const country = countryByCode[cca3];
  if (!country) continue;
  languageMetaMap[iso3Code] = {
    region: country.subregion || country.region || null,
    flagEmoji: country.flag || null,
  };
}

// Pass 2 — fill remaining from UN members
const unMembers = worldCountries.filter((c) => c.unMember);
for (const country of unMembers) {
  for (const [iso3Code] of Object.entries(country.languages)) {
    if (!languageMetaMap[iso3Code]) {
      languageMetaMap[iso3Code] = {
        region: country.subregion || country.region || null,
        flagEmoji: country.flag || null,
      };
    }
  }
}

// Pass 3 — fill anything still missing from territories
for (const country of worldCountries) {
  for (const [iso3Code] of Object.entries(country.languages)) {
    if (!languageMetaMap[iso3Code]) {
      languageMetaMap[iso3Code] = {
        region: country.subregion || country.region || null,
        flagEmoji: country.flag || null,
      };
    }
  }
}

// console.log("eng →", languageMetaMap["eng"]);
// console.log("fra →", languageMetaMap["fra"]);
// console.log("ara →", languageMetaMap["ara"]);
// console.log("zho →", languageMetaMap["zho"]);

for (const country of worldCountries) {
  const { languages, region, subregion, flag, translations } = country;

  for (const [iso3Code, nativeName] of Object.entries(languages)) {
    if (!languageMetaMap[iso3Code]) {
      languageMetaMap[iso3Code] = {
        region: subregion || region || null,
        flagEmoji: flag || null,
        nameNative: nativeName || null,
      };
    }
  }
}

async function main() {
  const languages = iso6393
    // .filter((lang) => lang.iso6392B || lang.iso6392T)
    .filter((lang) => lang.type === "living")
    .map((lang) => {
      const bcp47 = lang.iso6391 ?? lang.iso6393;
      const meta = languageMetaMap[lang.iso6393] ?? {};

      return {
        code: bcp47,
        nameEnglish: lang.name,
        nameNative: meta.nameNative ?? lang.name,
        script: null, // no reliable package for this without hardcoding
        rtl: isRtlLang(bcp47) ?? false,
        isSupported: true,
        region: meta.region ?? null,
        flagEmoji: meta.flagEmoji ?? null,
      };
    });

  await prisma.languages.createMany({
    data: languages,
    skipDuplicates: true,
  });

  console.log(`✅ Seeded ${languages.length} languages`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

// //CLEAR ALL THE RECORDS IN THE LANGUAGE TABLE.
// await prisma.languages.deleteMany({
//   where: {
//     isSupported: true,
//   },
// });
