# Befektetési segéd

Saját, telepíthető webapp (PWA): élő árfolyamokkal kiszámolja, mennyit ér a portfólióm, mennyire tér el a tervezett
felosztástól, és hogyan osszam el a következő havi befizetést, hogy eladás nélkül visszaálljanak az arányok.

- Árfolyamok: Alpha Vantage (ingyenes kulccsal napi 25 lekérés), devizaárfolyam: Frankfurter (kulcs nélkül).
- Minden adat csak a saját eszközön van, a böngésző tárolójában. A tárolóba csak a program kerül, adat nem.
- Internet nélkül is megnyílik, ilyenkor a legutóbbi árakkal számol.

Nem befektetési tanács: a saját tervemet számolja végig.

## Fájlok

| Fájl | Mire való |
|---|---|
| `index.html` | maga az app |
| `manifest.webmanifest` | név, ikon, hogy telepíthető legyen |
| `sw.js` | offline működés |
| `icon-*.png`, `apple-touch-icon.png` | ikonok |

## Frissítés

Ha módosítod az appot, a `sw.js` elején emeld meg a `VERZIO` számát (pl. `befseged-v2`),
különben a telepített app a régi változatot mutathatja.

## Kereskedőpult (`pult/`)

Külön telepíthető app kézi kereskedéshez: `pult/index.html`, saját `pult/sw.js` (módosításkor emeld a `VERZIO`-t) és ikonok.
Az élő piacokat a szerver `piacok.js` fájlja figyeli (külön Durable Object példány, az AI asztalt nem érinti). A napi hírek a
`pult/terv.json` fájlból jönnek, ezt hétköznap reggel egy ütemezett feladat frissíti. A kötések csak a telefonon tárolódnak.
