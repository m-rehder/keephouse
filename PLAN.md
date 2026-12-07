# keephouse – Plan

Stand: 2026-12-07. Alle Schritte der ersten Fassung sind gebaut; offene Punkte stehen unten.

## Ziel
Ein Hauptmodell (Claude Code, Codex, opencode, pi) entscheidet selbst, nicht zu schwierige Aufgaben an
**lokale Modelle** abzugeben. Drei Gründe:

1. **Kosten:** Das lokale Modell liest viel, das Hauptmodell bekommt nur das Ergebnis.
2. **Datenschutz:** Private Daten werden lokal verarbeitet und gelangen nicht in die Cloud.
3. **Mehrere eigene Modell-Server** werden gemeinsam genutzt.

Andere sollen es für ihre eigene Umgebung einrichten können.

## Bausteine

### 1. MCP-Server (für alle Agenten gleich)
- Werkzeug `delegate(task, files?, context?, kind?, difficulty?, model?)`. `files` sind **Pfade**; der Server liest sie
  selbst, das Hauptmodell sieht ihren Inhalt nicht. Zurück kommen das Ergebnis, Server, Modell, Tokens und Dauer.
- Werkzeug `servers()`: erreichbare Server, Modelle, Auslastung.
- Die Werkzeugbeschreibung sagt, **wann delegiert werden soll** (viel lesen, wenig zurückgeben; abgegrenzte Aufgaben;
  private Dateien) und **wann nicht** (Aufgaben, die das ganze Gespräch brauchen; schwierige Entwurfsentscheidungen).
- Transport: stdio (Standard) oder HTTP (`keephouse serve`, für Agenten in einer Sandbox).

### 2. Mehrere Modell-Server
- Jeder OpenAI-kompatible Endpunkt (Ollama, LM Studio, llama.cpp, vLLM …).
- Je Modell: `strength` (low/medium/high), `context`, `tasks`. Je Server: `concurrency`, `privacy` (`local`/`external`).
- **Auswahl:** das schwächste Modell, das zu Art und Schwierigkeit passt; ein ausdrückliches `model` hat Vorrang.
- **Ausfall:** kurze Erreichbarkeitsprüfung, sonst übernimmt das nächste passende Modell. Passt keins, kommt eine klare
  Fehlermeldung. **Es wird nie still in die Cloud ausgewichen.**

### 3. Datenschutz mit festen Sperrbereichen
- `blocked_paths` (Globs). Dateien daraus gehen nur an Server mit ausdrücklich `privacy: local`.
- Durchgesetzt wird das **im Werkzeug, nicht durch Vertrauen ins Modell**, in zwei Stufen:
  1. **Wächter je Agent** (Hook, Plugin, Erweiterung): prüft Datei-, Such- und Shell-Aufrufe und verweist auf
     `delegate`. Reine Textprüfung, folgt `cd`, Variablen und Platzhaltern; gegen `python -c`, Skripte oder `eval`
     machtlos.
  2. **Sandbox des Betriebssystems:** Claude Code mit seiner eingebauten Sandbox (`denyRead`), Codex mit einem
     Berechtigungsprofil (`deny`), pi und opencode über `keephouse run` (macOS `sandbox-exec`, Linux bubblewrap).
- Grenze (steht in der README): Was das lokale Modell zurückgibt, sieht die Cloud.

### 4. Werkzeuge für das lokale Modell (Wahl des Nutzers)
- `tools: off` (Standard, nur Text) oder `read` (`list_dir`, `read_file`, `grep` innerhalb von `tool_dirs`), global,
  je Server oder je Modell. Nie schreiben, nie Befehle ausführen; höchstens 10 Werkzeug-Runden.
- Sperrbereiche gelten auch hier: nur auf Servern mit `privacy: local`.

### 5. Statistik
- `calls.jsonl` neben der Konfiguration: Zeit, Server, Modell, Tokens, Dauer, ob ein Sperrbereich betroffen war.
  **Kein Aufgabentext, keine Dateinamen.**
- `keephouse stats`: Summen und eine grobe Ersparnis gegenüber Cloud-Preisen (`cloud_price`).

### 6. Einrichtung für andere
- `keephouse setup`: Endpunkte abfragen und prüfen, Konfiguration schreiben, in den gefundenen Agenten über deren
  eigenes `mcp add` eintragen, auf Wunsch den Wächter je Agent installieren.
- Die README erklärt Konfiguration, Sandbox je Agent und Betriebssystem, Grenzen und Beispiele.

## Technik
- Lizenz **Apache-2.0**. TypeScript/Node ≥ 22.17 (`path.matchesGlob`), offizielles MCP-SDK, `yaml`, `zod`;
  HTTP über das eingebaute `fetch`.

## Reihenfolge
1. [x] Plan festzurren (Werkzeuge entscheidet der Nutzer, Lizenz Apache-2.0)
2. [x] `delegate` mit einem Server, Dateien über Pfade
3. [x] Mehrere Server: Auswahl, Ausfall, `concurrency`
4. [x] Sperrbereiche und Wächter für Claude Code
5. [x] Werkzeuge `read` für das lokale Modell
6. [x] Statistik und `keephouse stats`
7. [x] `setup` und Wächter für Claude Code, Codex, opencode und pi
8. [x] README
9. [x] Harte Sperre per Sandbox: `keephouse serve`, `keephouse run` (macOS, Linux), Anleitung für Claude Code und Codex

## Entscheidungen
- **npm:** `keephouse@0.1.0` veröffentlicht am 2026-12-07; `prepublishOnly` führt die Tests aus. npm legt beim
  Veröffentlichen mit 2FA erst einen Platzhalter `0.0.0-stage` an; ohne interaktive Bestätigung (z. B. über `!` in
  Claude Code) bleibt es dabei, also im Terminal veröffentlichen oder `--otp` mitgeben. `serverCommand` nimmt den
  Paketnamen aus `package.json`, damit ein npx-Start nie ein fremdes Paket gleichen Befehlsnamens trifft.
- Name **keephouse** (2026-12-07, vorher „localhand“): `localhand` ist auf npm schon vergeben, an ein geschlossenes
  Agenten-Programm mit ähnlichem Thema. `keephouse` war auf npm frei, auf GitHub praktisch unbelegt, ohne
  gleichnamiges KI-Werkzeug („keep house“: das Haus hüten, die Daten bleiben daheim).
- Konfigurationsschlüssel und Werte sind englisch; dieser Plan bleibt deutsch.
- Ohne `privacy`-Angabe gilt ein Server als `external`: private Dateien gehen nur an ausdrücklich lokale.
- Wächter ohne Konfiguration sperrt nichts; bei kaputter Konfiguration verweigert er alles (lieber zu streng).
  Ein bloßer Home-Pfad im Shell-Befehl (`ls ~`, `grep -r x ~`) gilt als Suche über einen Sperrbereich.
- Eine leere Modellantwort gilt als Fehler (überlastete Server antworten mit HTTP 200 und leerem Text).
- `setup` ruft die `mcp add`-Befehle der Agenten auf, statt fremde Konfigurationsdateien zu bearbeiten.
- Wächter für pi und opencode rufen per `spawnSync` denselben `keephouse hook` auf; schlägt der Aufruf fehl, läuft das
  Werkzeug weiter (wie bei Claude-Code-Hooks). Der Startbefehl nimmt `node` aus dem PATH, nicht den aufgelösten Pfad,
  damit ein umziehendes Node den Schutz nicht still abschaltet.
- `keephouse serve` hört nur auf 127.0.0.1 und verlangt einen Schlüssel im URL-Pfad, damit Webseiten im Browser den
  Port nicht nutzen können (DNS-Rebinding).

## Erkenntnisse
- **Denkende Modelle:** Bei manchen Modellen (z. B. Qwen3 „Thinking“ in Ollama) lässt sich das Denken über `/v1` nicht
  abschalten; das kostet bei kurzen Aufgaben die meiste Zeit. Größere Modelle sind oft schneller *und* genauer.
- **GPU-Speicher:** Ollama lädt Modelle mit ihrem vollen Kontext; zwei große Modelle nebeneinander können Metal
  überlasten. Dann kommen leere Antworten mit HTTP 200, und die Server bleiben bis zum Neustart im Fehlerzustand.
- **Pro Projekt abschalten:** Codex `enabled = false` in `.codex/config.toml` wirkt nur in vertrauten Projekten, `codex mcp get/list` ignoriert die Projektdatei; opencode verwirft einen Projekteintrag mit nur `"disabled": true`, `permissions`-deny greift.
- **Codex:** Hooks laufen erst nach Freigabe mit `/hooks`; jede Änderung am Hook verlangt eine neue Freigabe. Die Liste in `/hooks` zeigt `statusMessage` als Namen (sonst „Unnamed hook“, nicht dokumentiert). Dateiänderungen kommen als `apply_patch` (Pfade in den
  Kopfzeilen). Berechtigungsprofile (Beta) wirken nur, wenn nirgends `sandbox_mode` gesetzt ist; MCP-Server laufen
  außerhalb davon.
- **opencode 2:** `opencode run` und die App arbeiten über den Hintergrunddienst; der kennt neue Plugins erst nach
  `opencode reload` und liegt außerhalb jeder Sandbox, die man um `opencode` legt. Deshalb `--standalone`.
- **Sandbox in der Sandbox:** macOS lehnt sie ab (`sandbox_apply: Operation not permitted`). Codex, das seine Befehle
  selbst per Seatbelt startet, lässt sich deshalb nicht in `keephouse run` stecken; ebenso scheitert der Live-Test
  der Sandbox, wenn er in einer anderen läuft (er überspringt sich dann).
- **Erbende Sandbox:** Ein per stdio gestarteter MCP-Server erbt die Sandbox seines Agenten und kann die privaten
  Dateien dann selbst nicht lesen. Agenten unter `keephouse run` brauchen keephouse deshalb per HTTP.
- **Claude-Code-Sandbox:** Git über SSH geht darin auf macOS nicht. `excludedCommands` helfen nur, wenn der ganze
  Aufruf passt (kein `cd … &&`, keine Pipe, kein Platzhalter mitten im Muster). Ausgenommene Befehle laufen ganz ohne
  Sandbox. `.git/config` ist darin schreibgeschützt.
- **Ubuntu ab 24.04** blockiert bubblewrap (`setting up uid map: Permission denied`), solange AppArmor ihm keine
  Benutzer-Namensräume erlaubt.
- **Werkzeuge:** TypeScript 7 lädt `@types/node` nicht mehr von selbst (`"types": ["node"]`). `readline/promises`
  verliert per Pipe gelieferte Zeilen; `setup` liest deshalb über den Iterator. `node --test test/` scheitert unter
  Node 24; `node --test` findet die Tests selbst.

## Offene Punkte
- Code-Audit vom 2026-12-07: 16 Befunde in 0.1.3 behoben, je ein Test in `test/regressions.test.js`; ohne Test blieb
  nur `uninstall` bei `opencode.json` mit Kommentaren (der Test würde echte `mcp remove`-Befehle auslösen).
- Wächter: Heredoc-Inhalte (Skripte, Commit-Texte über `-F -`) werden seit 0.1.2 übersprungen, außer sie gehen an
  eine Shell oder enthalten ohne Anführungszeichen an der Endmarke `$(…)` (seit 0.1.3). Erwähnungen in Argumenten (`git commit -m "…~/Privat…"`, Regex in `grep`) werden weiter verweigert.
- `lock` für pi/opencode unter Linux richtet keinen Dienst ein (nur Hinweis auf systemd --user); ungetestet.
- Linux am 2026-12-07 geprüft (0.1.3 aus npm, privilegierter Wegwerf-Container mit Debian 12 und bubblewrap 0.8.0, als
  root): `keephouse run`, Wächter, `doctor`, `lock pi` bestehen 20 Prüfungen. Offen bleibt der Lauf als gewöhnlicher
  Nutzer auf einem Rechner, der Benutzer-Namensräume erlaubt (im Container: `setting up uid map: Permission denied`).
- Windows: Wächter mit Windows-Pfaden ungetestet; `keephouse run` gibt es dort nicht.
