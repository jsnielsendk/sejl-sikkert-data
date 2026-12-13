# sejl-sikkert-data

`npm run build-data` henter DMI-vind (HARMONIE) og DMI-strøm (DKSS) for danske farvande og skriver kompakte JSON-filer i `out/`.

Fliserne, omridset og gitteret står i `src/config.ts`: 20 fliser på ca. 100 km, der dækker Danmarks farvande. Hver flise bliver et 10×10-gitter pr. time. Den stærkeste vektor beholdes i hvert felt, og timerne er +0 til +48 i trin på 3 timer. Konverteringen er kopieret fra [sejl-sikkert-app](https://github.com/jsnielsendk/sejl-sikkert-app) ved commit `aa67b261981f151cc7869945ec0bcfb0f8917719`.

Kaldet til DMI sker serielt med pause. 429 og 5xx prøves igen mindst tre gange pr. request, i praksis op til seks kald, med stigende backoff. `Retry-After` på højst 120 sekunder ventes ud, også på 5xx. Er headeren over 120 sekunder, opgives URL'en med det samme: flisen tæller som fejlet og genbruges. Hvert forsøg logges som `DMI attempt`. Der bruges ingen API-nøgle. `out/` er lokalt output og skal ikke committes. `manifest.json` skrives, når mindst én flise kan publiceres. Mappen får også `index.html` med kreditering og en `.nojekyll`.

Tallene afrundes først, når flisen skrives: vindstyrke rundes op til hele m/s med Math.ceil, fordi appens pilegrænse på 2,5 kn ikke er et helt m/s. Strømstyrke bliver 0,01 m/s, retning hele grader i [0, 360), og koordinater 0,0001°. 359,6° skrives som 0, ikke 360. Den stærkeste vektor vælges stadig på fuld præcision. Formatversionen er 1. Er fart, retning eller en koordinat ikke et endeligt tal, kaster skrivningen, buildet fejler, og deploy kører ikke.

Pausen mellem DMI-kald, også mellem flisernes cubes, er 2 sekunder. Sæt `DMI_PAUSE_MS` til et andet millisekundtal, hvis pausen skal ændres. Ved 429 og 5xx bruges `Retry-After`, når headeren er højst 120 sekunder. En længere header opgiver URL'en i stedet for at kappe ventetiden. Uden header venter kaldet eksponentielt fra 20 sekunder med jitter, højst 120 sekunder pr. ventetid og højst 6 minutter i alt for samme URL. Hvert forsøg skrives i loggen med status og ventetid.

Én flise, vind eller strøm, kan fejle uden at stoppe bygget. Efter genforsøgene hentes den sidste gode udgave fra den publicerede Pages-version. Den genbrugte fil beholder sit eget `modelRunAt`. Manifestet får `reused: true` og `ageMs`, som er alderen af `modelRunAt` ved `generatedAt`. Findes der ingen tidligere fil, udelades flisen, og den står i `omitted` med årsag. Appen læser kun `tiles` og ignorerer de ekstra felter. Bygget fejler kun, når alle fliser fejler. Så skrives der ikke et manifest, og deploy kører ikke.

`FORCE_DMI_429_TILES=r0c2` tvinger HTTP 429 på de navngivne flisers cubes, så genforsøg og genbrug kan bevises, uden at DMI selv svarer 429. Flere id'er adskilles med komma. Workflow-inputtet `force_429_tiles` sætter variablen og springer deploy over, så en beviskørsel ikke publiceres.

`src/app/checksums.json` har sha256 af appens originale filer ved `7dd41ec73ad5ed2e3b4738800a245dd2e37c890d` i `files`. `excerpts` er sha256 af kopierne i dette repo. Testen fejler, hvis en kopi ændres uden at `excerpts` opdateres. App-repoet er privat, så CI henter ikke kilderne og bruger ikke et token.

Workflowet `build-deploy` kører `47 */3 * * *` og backup-linjen `17 1-23/3 * * *`, plus `workflow_dispatch`, et push til `main` der kun ændrer `trigger/build.txt`, og `issues` med `types: [opened]`. Et issue starter build-jobbet kun når titlen er `build`, og forfatteren er `jsnielsendk` eller `OWNER`. Andre issues springer jobbet over og rører hverken DMI eller Pages. `issues`-eventet kører workflow-filen fra default-branchen `main`. Miljøet `github-pages` tillader kun `main`, så deploy fra det event bliver accepteret. Når issuet er et rigtigt build-kald, lukker et separat job det bagefter og skriver `built`, `skipped` eller `failed` plus run-URL. Det job har `issues: write` og kører med `if: always()` efter build og deploy. `force=true` gælder kun `workflow_dispatch`. Gruppen `pages-data` ligger på `build` og `deploy`, ikke på hele workflowet, så et issue der ikke er et build ikke kan aflyse en ventende plan.

Før build sammenlignes DMI's seneste modelkørsel med manifestets `modelRuns`. Instans-id'er i fremtiden og ældre end 24 timer ignoreres, samme filter som `pickModelRun`. Der bygges, hvis mindst én kørsel er nyere, også når den anden model ikke svarer. Den manglende model logges som warning. Svarer ingen model med en nyere kørsel, skrives en advarsel, og der bygges kun når alderen er mindst 2 timer. Der bygges også, hvis manifestet er mindst 12 timer gammelt, hvis det ikke kan læses, eller hvis tidsstemplet ligger i fremtiden (`MANIFEST_FUTURE`). Samme kørsel og et yngre manifest springes over. Over seks timer skrives `MANIFEST_STALE`. Checkout er `ref: main`, så trigger-committen ikke kan skifte koden. Fejler alle fliser, fejler buildet, deploy kører ikke, og den sidste gode Pages-udgave bliver liggende. En enkelt fejlet flise genbruges eller udelades, og deploy kører, når mindst én flise er med. Deploy-jobbet kræver `needs.build.result == 'success'`. Et beviskald med `force_429_tiles` deployer ikke.

En branch som `trigger/build` kan ikke bruges. Miljøet `github-pages` tillader kun branchen `main`, og et push kører workflow-filen fra det commit der pushes. En sidebranch kunne derfor både blive afvist ved deploy og køre en anden workflow-fil. Ulempen ved filen på `main` er, at hvert kald er et commit på `main`, at branch protection kan blokere det, og at merge af det commit der tilføjer filen selv starter ét build.

## Watchdog

`pages-watchdog.yml` kører `7 * * * *` og backup-linjerne `23 * * * *`, `37 * * * *` og `53 * * * *`. GitHub dropper enkelte slots, og ét minut i timen kan være stille i mange timer, så både det tvungne byg og 6-timers-alarmen udebliver. Minutterne ligger væk fra timeslaget og fra build-slots :17 og :47. En ændring af cron-listen registrerer schedule igen. De ekstra kørsler læser kun det publicerede manifest uden cache. Et tvunget byg venter stadig nedkølingen på 1 time ud, så DMI ikke kaldes oftere. Jobbet checker `main` ud. Uret er den ældste `modelRunAt` på fliserne. Er `tiles` tom, bruges `modelRuns`. Er uret over 4 timer (`WATCHDOG_FORCE_MS`), eller mangler manifestet, startes `build-deploy` med `workflow_dispatch`, `ref: main` og `force=true` via `GITHUB_TOKEN`. Præcis 4 timer tvinger ikke. Kører et build allerede, ventes der på det. Er det seneste vellykkede tvungne dispatch (`workflow_dispatch` med `force=true`, navngivet `watchdog-force`) startet for under 1 time siden (`WATCHDOG_COOLDOWN_MS`), tvinges der ikke et nyt byg. Det gælder også, når bygget lykkedes, men `modelRunAt` stadig er mindst 4 timer, fordi DMI ikke har publiceret en nyere kørsel. Planlagte kørsler tæller ikke, heller ikke når de kommer hvert 1,5 time og springer selve bygget over. Et fejlet byg tæller heller ikke. `Retry-After` over 120 sekunder opgiver stadig URL'en. Der oprettes ingen konto og ingen secret.

Er `modelRunAt` over 6 timer (`WATCHDOG_ALARM_MS`, samme grænse som `STALE_WARN_MS`), oprettes eller opdateres ét åbent issue med titlen `Pages-data ældre end 6 t` og label `pages-stale`, også når cooldown springer et nyt tvunget byg over. Et tvunget byg ved 4 timer åbner ikke issuet, når data efter forsøget stadig er under 6 timer. Teksten har alder, `modelRunAt`, seneste run-id og fejl. Når data igen er under 6 timer, lukkes issuet. Engineering Lead læser issuet og melder til Chief of Staff.

`workflow_dispatch` med `scenario=stale-test` opretter issuet og lukker det igen uden DMI og uden build. Schedule kører kun live-jobbet, aldrig stale-test. Scenariet lukker kun et issue, det selv har oprettet.

DKSS publicerer en kørsel hver 6. time, ofte senere end timeslaget. Den ældste `modelRunAt` kan derfor være over 4 timer, selv om den seneste tilgængelige kørsel allerede ligger på Pages. Så starter watchdog et build. Alarmen holdes kun åben, når uret er over 6 timer, indtil en nyere kørsel er publiceret. Et byg der ikke finder en nyere DMI-kørsel, åbner ikke issuet af sig selv. Det følger appens grænse: 12 timer på hver flises `modelRunAt`.

Cloudflare Cron erstatter denne GitHub-watchdog, når Jacobs Cloudflare-konto findes, senest 15. januar 2027. Indtil da beholdes både den eksisterende schedule og watchdog. Opret ikke kontoen her, og tilføj ikke secrets.

## CoS-kald

Cursor-agenten har `contents:write` og ikke `actions:write`. `workflow_dispatch` svarer derfor 403. Kaldet der starter buildet er opdatering af triggerfilen på `main`:

```text
create_or_update_file
  owner: jsnielsendk
  repo: sejl-sikkert-data
  branch: main
  path: trigger/build.txt
  message: trigger: build DMI tiles
  content: <ny UTC-tidsstempel-linje, fx 2026-11-26T18:00:00Z>
  sha: <blob-sha for den nuværende fil; påkrævet når filen findes>
```

`sha` hentes med GET `https://api.github.com/repos/jsnielsendk/sejl-sikkert-data/contents/trigger/build.txt?ref=main` (feltet `sha`). Uden `sha` afviser GitHub opdateringen. Indholdet skal være nyt, ellers er der intet commit og intet push.

## Seneste modelkørsel

Billigste metadata-kald er instances-listen. Samlingens metadata har forecast-udstrækning, ikke modelkørsel-id. `limit=1` gør ikke dokumentet mindre. Målt 2026-11-26: HARMONIE 320372 bytes, DKSS NSBS 190781 bytes.

- Vind: `GET https://opendataapi.dmi.dk/v1/forecastedr/collections/harmonie_dini_sf/instances`
- Strøm: `GET https://opendataapi.dmi.dk/v1/forecastedr/collections/dkss_nsbs/instances`
- Felt: `instances[].id`. Tag den største tid inden for de seneste 24 timer. Et id i fremtiden eller ældre end 24 timer tæller ikke. Eksempel: `{"instances":[{"id":"2026-11-26T150000Z"},{"id":"2026-11-26T120000Z"}]}` bliver `2026-11-26T15:00:00.000Z`.
- Manifest: `GET https://jsnielsendk.github.io/sejl-sikkert-data/manifest.json?t=<GITHUB_RUN_ID>` feltet `modelRuns[].modelRunAt` for samme `modelRuns[].model`. Nyere DMI-tid bygger.

`keepalive.yml` committer `keepalive.txt` den 1. i måneden. GitHub slår planlagte workflows fra efter 60 dage uden aktivitet i repoet, og den månedlige commit holder dem i gang. `contents: write` gælder kun det job.

## Licens

Koden i dette repo er MIT. Se [LICENSE](LICENSE).

Vejrdataene er bearbejdet DMI-data og er under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/):

Kilde: DMI (Danmarks Meteorologiske Institut), bearbejdet.
