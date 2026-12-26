# sejl-sikkert-data

`npm run build-data` henter DMI-vind (HARMONIE) og DMI-strøm (DKSS) for danske farvande og skriver kompakte JSON-filer i `out/`. Dykker-tilstand skriver desuden `out/dive/` med dybdestrøm og vandtemperatur. De filer ligger uden for `manifest.json`, så en slået-fra Dykker-tilstand stadig henter +0 B.

Fliserne, omridset og gitteret står i `src/config.ts`: 20 fliser på ca. 100 km, der dækker Danmarks farvande. Hver flise bliver et 10×10-gitter pr. time. Den stærkeste vektor beholdes i hvert felt, og timerne er +0 til +48 i trin på 3 timer. Konverteringen er kopieret fra [sejl-sikkert-app](https://github.com/jsnielsendk/sejl-sikkert-app) ved commit `aa67b261981f151cc7869945ec0bcfb0f8917719`.

Kaldet til DMI sker serielt med pause. 429 og 5xx prøves igen mindst tre gange pr. request, i praksis op til seks kald, med stigende backoff. `Retry-After` på højst 120 sekunder ventes ud, også på 5xx. Er headeren over 120 sekunder, opgives URL'en med det samme: flisen tæller som fejlet og genbruges. Hvert forsøg logges som `DMI attempt`. Der bruges ingen API-nøgle. `out/` er lokalt output og skal ikke committes. `manifest.json` skrives, når mindst én flise kan publiceres. Mappen får også `index.html` med kreditering og en `.nojekyll`.

Tallene afrundes først, når flisen skrives: vindstyrke rundes op til hele m/s med Math.ceil, fordi appens pilegrænse på 2,5 kn ikke er et helt m/s. Strømstyrke bliver 0,01 m/s, retning hele grader i [0, 360), og koordinater 0,0001°. 359,6° skrives som 0, ikke 360. Vandstand (`waterLevel`) er meter relativt til middelvandstand og afrundes til 0,01 m. Manglende vandstand skrives som `null`, aldrig som 0. Den stærkeste vektor vælges stadig på fuld præcision. Formatversionen er 1. Er fart, retning eller en koordinat ikke et endeligt tal, kaster skrivningen, buildet fejler, og deploy kører ikke.

Pausen mellem DMI-kald, også mellem flisernes cubes, er 2 sekunder. Sæt `DMI_PAUSE_MS` til et andet millisekundtal, hvis pausen skal ændres. Ved 429 og 5xx bruges `Retry-After`, når headeren er højst 120 sekunder. En længere header opgiver URL'en i stedet for at kappe ventetiden. Uden header venter kaldet eksponentielt fra 20 sekunder med jitter, højst 120 sekunder pr. ventetid og højst 6 minutter i alt for samme URL. Hvert forsøg skrives i loggen med status og ventetid.

Én flise, vind eller strøm, kan fejle uden at stoppe bygget. Efter genforsøgene hentes den sidste gode udgave fra den publicerede Pages-version. Den genbrugte fil beholder sit eget `modelRunAt`. Manifestet får `reused: true` og `ageMs`, som er alderen af `modelRunAt` ved `generatedAt`. Findes der ingen tidligere fil, udelades flisen, og den står i `omitted` med årsag. Appen læser kun `tiles` og ignorerer de ekstra felter. Bygget fejler kun, når alle fliser fejler. Så skrives der ikke et manifest, og deploy kører ikke.

## Dykker-tilstand

Dykkerfliserne bruger samme 20-flisers gitter og samme 10×10-felter som vejrfliserne. Hver celle har de låste niveauer `surface`, `5m`, `10m` og `bottom`. Hvert niveau har `speed` i m/s, `directionDegrees` mod den retning vandet løber, og `waterTempC` i °C. `bottom` gemmer også `bottomDepthM`. Filerne ligger i `dive/<id>.json`, og oversigten ligger i `dive/manifest.json`. Telefonen kalder ikke DMI. Appen henter kun disse Pages-filer, når Dykker-tilstand er slået til.

DMI navngiver dybdelag som parametre. `dkss_idw` har eksakte lag `current-5m-*`, `water-temperature-5m`, `current-10m-*` og `water-temperature-10m`. `dkss_nsbs` har ikke de lag: 4 m pakkes som `5m`, og 9 m pakkes som `10m`. `bottom` er det dybeste lag, hvor `u`, `v` og temperatur alle er gyldige. Stigen er overflade plus `[1, 3, 5, 8, 10, 14, 20, 25, 31, 41, 55, 75]` m for `dkss_idw` og `[4, 9, 15, 21, 31, 41, 55, 75, 113, 225, 525]` m for `dkss_nsbs`. DMI afviser en cube, når modeltrin gange parametre overstiger 1000, så dykkerkaldet deles i 12-timers vinduer. En midlertidig dykkerfejl genbruger den sidste `dive/`-fil eller udelader flisen. Vejrfliserne og `manifest.json` publiceres stadig.

Dykkerfasen har et samlet tidsbudget `DIVE_PHASE_MAX_MS` (standard 10 minutter) og en afbryder efter `DIVE_MAX_CONSECUTIVE_FAILURES` fejl i træk (standard 3). Når budgettet er brugt, eller afbryderen er åben, hentes der ikke flere DMI-dykkercubes; resten genbruger de sidste `dive/`-filer. Et HTTP 200-svar uden de forventede dybdeparametre, med tomme `ranges` eller uden værdier tæller som fejl og overskriver ikke en tidligere god dykkerflise. Strømkomponenter og fart over 10 m/s behandles som manglende. En fejl i dykkerfasen, også ved skrivning af `dive/manifest.json`, stopper ikke publiceringen af vejrfliserne.

`FORCE_DMI_429_TILES=r0c2` tvinger HTTP 429 på de navngivne flisers cubes, så genforsøg og genbrug kan bevises, uden at DMI selv svarer 429. Flere id'er adskilles med komma. Workflow-inputtet `force_429_tiles` sætter variablen og springer deploy over, så en beviskørsel ikke publiceres.

`src/app/checksums.json` har sha256 af appens originale filer ved `7dd41ec73ad5ed2e3b4738800a245dd2e37c890d` i `files`. `excerpts` er sha256 af kopierne i dette repo. Testen fejler, hvis en kopi ændres uden at `excerpts` opdateres. App-repoet er privat, så CI henter ikke kilderne og bruger ikke et token.

Workflowet `build-deploy` kører `47 */3 * * *` og backup-linjen `17 1-23/3 * * *`, plus `workflow_dispatch`, et push til `main` der kun ændrer `trigger/build.txt`, og `issues` med `types: [opened]`. Et issue starter build-jobbet kun når titlen er `build`, og forfatteren er `jsnielsendk` eller `OWNER`. Andre issues springer jobbet over og rører hverken DMI eller Pages. `issues`-eventet kører workflow-filen fra default-branchen `main`. Miljøet `github-pages` tillader kun `main`, så deploy fra det event bliver accepteret. Når issuet er et rigtigt build-kald, lukker et separat job det bagefter og skriver `built`, `skipped` eller `failed` plus run-URL. Det job har `issues: write` og kører med `if: always()` efter build og deploy. `force=true` gælder kun `workflow_dispatch`. Gruppen `pages-data` ligger på `build` og `deploy`, ikke på hele workflowet, så et issue der ikke er et build ikke kan aflyse en ventende plan.

Før build sammenlignes DMI's seneste modelkørsel med manifestets `modelRuns`. Instans-id'er i fremtiden og ældre end 24 timer ignoreres, samme filter som `pickModelRun`. Der bygges, hvis mindst én kørsel er nyere, også når den anden model ikke svarer. Den manglende model logges som warning. Svarer ingen model med en nyere kørsel, skrives en advarsel, og der bygges kun når alderen er mindst 2 timer. Der bygges også, hvis manifestet er mindst 12 timer gammelt, hvis det ikke kan læses, eller hvis tidsstemplet ligger i fremtiden (`MANIFEST_FUTURE`). Samme kørsel og et yngre manifest springes over. Over seks timer skrives `MANIFEST_STALE`. Checkout er `ref: main`, så trigger-committen ikke kan skifte koden. Fejler alle fliser, fejler buildet, deploy kører ikke, og den sidste gode Pages-udgave bliver liggende. En enkelt fejlet flise genbruges eller udelades, og deploy kører, når mindst én flise er med. Deploy-jobbet kræver `needs.build.result == 'success'`. Et beviskald med `force_429_tiles` deployer ikke.

En branch som `trigger/build` kan ikke bruges. Miljøet `github-pages` tillader kun branchen `main`, og et push kører workflow-filen fra det commit der pushes. En sidebranch kunne derfor både blive afvist ved deploy og køre en anden workflow-fil. Ulempen ved filen på `main` er, at hvert kald er et commit på `main`, at branch protection kan blokere det, og at merge af det commit der tilføjer filen selv starter ét build.

## Watchdog

`pages-watchdog.yml` kører `7 * * * *` og backup-linjerne `23 * * * *`, `37 * * * *` og `53 * * * *`. GitHub dropper enkelte slots. Minutterne ligger væk fra timeslaget og fra build-slots :17 og :47. En ændring af cron-listen registrerer schedule igen. Jobbet checker `main` ud. Hvert live-kald læser manifestet og spørger DMI én gang pr. collection (`GET https://opendataapi.dmi.dk/v1/forecastedr/collections/<collection>/instances`). Collectionerne er dem, manifestet nævner i `tiles` eller `modelRuns`, herunder `harmonie_dini_sf`, `dkss_nsbs` og `dkss_idw`. Kaldene går gennem den samme serielle klient som bygget: pause `DMI_PAUSE_MS` (2 sekunder), `Retry-After` på højst 120 sekunder, og opgivelse over 120 sekunder. Det holder sig under DMI's fair use på 500 kald pr. 5 sekunder. Der bruges ingen API-nøgle. Der oprettes ingen konto og ingen secret.

Data er friske, når hver collection bruger den nyeste kørsel, DMI udbyder. Nyeste kørsel er samme filter som `pickModelRun`: et instans-id i fremtiden eller ældre end 24 timer tæller ikke. Watchdog starter `build-deploy` med `workflow_dispatch`, `ref: main` og `force=true` kun når DMI har en nyere kørsel end manifestet for mindst én collection, eller når manifestet mangler eller uret ikke kan læses. Et gammelt `modelRunAt` starter ikke et byg, når DMI ikke har noget nyere. Kører et build allerede, ventes der på det. Er det seneste vellykkede tvungne dispatch (`workflow_dispatch` med `force=true`, navngivet `watchdog-force`) startet for under 1 time siden (`WATCHDOG_COOLDOWN_MS`), tvinges der ikke et nyt byg. Planlagte kørsler tæller ikke, heller ikke når de kommer hvert 1,5 time og springer selve bygget over. Et fejlet byg tæller heller ikke.

Alarmen er stadig ét issue med label `pages-stale`. Titlen er `Pages-data er ikke friske`. Et ældre issue med titlen `Pages-data ældre end 6 t` lukkes eller opdateres af samme mekanisme, når den nye regel vurderes. Der alarmeres i to tilfælde. (a) En collection bruger stadig ikke DMI's nyeste kørsel, når der er gået mere end `WATCHDOG_PUBLISH_LAG_MS` siden DMI udgav den. (b) En collections `modelRunAt` er ældre end `WATCHDOG_RUN_AGE_MS`, også når den kørsel er den nyeste, DMI har. Præcis grænsen alarmerer ikke. Begge tal står kun i `src/config.ts` (1 time og 10 timer). Teksten har alder, `modelRunAt`, seneste run-id og fejl. Når reglen igen holder, lukkes issuet. Det gælder også under cooldown. Engineering Lead læser issuet og melder til Chief of Staff.

Udgivelsestidspunktet er DMI's eget. EDR-listen har ikke et udgivelsesfelt, kun `instances[].id`. Udgivelsen læses fra DMI STAC: `GET https://opendataapi.dmi.dk/v1/forecastdata/collections/<collection>/items?modelRun=<tid>&limit=1&sortorder=datetime,DESC`. STAC accepterer kun `sortorder=datetime,DESC`. Andre værdier, også sortering på `created`, svarer HTTP 400. Med `limit=1` er det ene item det seneste forecast-skridt, og `properties.created` er tidspunktet, DMI lagrede det skridt. DMI skriver skridtene i rækkefølge, så det tidspunkt er, når kørslen er færdigudgivet. STAC kaldes kun, når mindst én collection ikke allerede ligger på den nyeste instans, og højst ét STAC-kald pr. watchdog-kørsel. Hvis flere collections halter, får den med den ældste manifest-kørsel kaldet. De andre, og en kørsel uden gyldigt `properties.created` (feltet mangler, kan ikke parses, eller ligger i fremtiden), bruger det tidspunkt, watchdog først så kørslen udbudt. Det logges som `publish time missing`, og uret starter der, så der ikke alarmeres, før grænsen er passeret. Tidspunktet gemmes på issuet `watchdog-dmi-seen` (ikke en alarm, uden label `pages-stale`), så næste kørsel husker det. Appen og dens baggrundsopdatering røres ikke.

`workflow_dispatch` med `scenario=stale-test` opretter issuet og lukker det igen uden DMI og uden build. Schedule kører kun live-jobbet, aldrig stale-test. Scenariet lukker kun et issue, det selv har oprettet.

DKSS publicerer en kørsel hver 6. time, ofte senere end timeslaget. En kørsel kan derfor være 9,5 time gammel og stadig være den nyeste, DMI udbyder. Det er friskt: der tvinges ikke et byg, og der alarmeres ikke, før kørslen er over 10 timer. Det var fejlalarmen den 14. december 2026.

Gruppen `pages-data` på både `build` og `deploy` har `queue: max` og `cancel-in-progress: false`. `queue` er en dokumenteret GitHub Actions-nøgle med værdierne `single` (standard, højst én ventende, som den nye kørsel erstatter) og `max` (op til 100 ventende, i den rækkefølge de begyndte at vente). `queue: max` må ikke kombineres med `cancel-in-progress: true`. En ventende planlagt kørsel bliver derfor ikke droppet, når deploy-jobbet bruger samme gruppe. actionlint 1.7.12 kender ikke nøglen endnu ([rhysd/actionlint#657](https://github.com/rhysd/actionlint/issues/657)). `.github/actionlint.yaml` ignorerer kun fejlen `unexpected key "queue"` i `build-deploy.yml`. Al anden lint kører stadig. Se [Control the concurrency of workflows and jobs](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency).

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
