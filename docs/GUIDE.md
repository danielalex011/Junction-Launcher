# Junction guide

A short tour of what everything does. The pictures use demo data.

If you have never used a launcher before: **sign in, make an instance, press Play.** Everything below is detail.

**Prefer to be shown inside the app?** Junction has a one-minute guided tour: click **Take a quick tour** on an empty Home page, use **Settings → Help & about → Take the tour**, or press **Ctrl+K** and type *tour*. It lights up each part of the sidebar and says what it does. Use **Next** and **Back** or the arrow keys, and **Esc** to stop.

---

## The words you will see

| Word | What it means |
| --- | --- |
| **Instance** | Your own copy of Minecraft with its own mods, settings and worlds. Break one and the others are fine. |
| **Mod** | An add-on that changes the game. |
| **Modpack** | A ready-made bundle of mods that work together. |
| **Mod loader** | The thing mods plug into. **Vanilla** = none (plain Minecraft), **Fabric** = the most popular and a good default, **Quilt** = works with most Fabric mods, **Forge / NeoForge** = the classic loaders, used by many big modpacks. A mod only works with the loader it was made for. |
| **Modrinth / CurseForge** | The two websites mods come from. Junction searches both at once. |

---

## The sidebar

<img src="screenshots/home.png" alt="Junction's Home page" width="760">

| Button | What it does |
| --- | --- |
| **Search (Ctrl+K)** | Finds your instances, mods and settings from anywhere. Type a few letters and press Enter. |
| **Home** | The instance you played last with a big **Play** button, an updates bar, your other instances, Minecraft news and popular modpacks. The first time, it shows three steps to get started. |
| **Library** | All your instances, with search, sorting and groups. **New instance** makes one; **Import** brings in instances from other launchers. |
| **Browse** | Search mods, modpacks, resource packs, shaders and data packs. |
| **Screenshots** | The pictures you took with F2, from all your instances. |
| **Skins** | Change your skin and cape. |
| **Settings** | Memory, Java, themes, downloads and more. |
| **Activity** | Everything that is downloading or installing, with pause and cancel. |
| **Account** (bottom left) | Sign in, switch accounts or add an offline one. |
| **Paintbrush** | Jumps to Appearance. |

---

## Your account

<img src="screenshots/account-menu.png" alt="The account menu" width="760">

Click the account at the bottom left and choose **Add Microsoft account**. You sign in on Microsoft's own page, so your password never goes through Junction. The signed-in account has an **Active** badge; click another to switch. **Offline accounts** (play without signing in) unlock after you have signed in once with an account that owns Minecraft.

---

## Making an instance

<img src="screenshots/new-instance.png" alt="The New instance window" width="760">

**Library → New instance.** The suggestions are fine for most people:

- **Start from:** *Blank*, a *Template* you saved before, or a *Modpack + template*.
- **Mod loader:** a one-line hint under the buttons tells you what each one is.
- **Minecraft version:** the newest is picked for you. The loader version is too; to choose another one, open **Advanced: loader version**.
- **The picture** next to the name: click it to choose another one (see [Instance pictures](#instance-pictures)).

Press **Create**, then **Play** on its card. The first launch downloads the game and the right Java by itself, so it takes a few minutes.

---

## Your Library

<img src="screenshots/library.png" alt="The Library, with instances in groups" width="760">

With two or more instances you can tidy up:

- **Search** by name, loader, Minecraft version, modpack or group.
- **Sort by** last played, name, Minecraft version or playtime.
- **New group** puts the instances you tick under one heading. Click a heading to fold it. To move an instance, drag its card to another group, or right-click it and choose **Move to group…**. Removing a group never deletes its instances.

### Instance pictures

Click the picture at the top of an instance's page, or drop an image on it. Pick a pixel **Symbol** and a background colour, use **Your picture** (PNG, JPG, WebP or GIF, up to 5 MB, cropped to a square), or just the first **Letter** of the name. An instance made from a modpack can go back to the pack's own picture.

---

## Finding and installing mods

<img src="screenshots/browse-install-from.png" alt="The Install from window" width="760">

**Browse** searches Modrinth and CurseForge together. A project on both sites shows once with a badge for each. For a mod, click **Install…** and pick the instance (**Add mods** inside an instance installs straight into that one). For a modpack, **Install** makes a new instance from it. When a modpack is on both sites, **Install from…** shows what each site offers (newest version, Minecraft version, loader) so you can choose.

Some CurseForge authors only allow downloads from their own page. Junction then opens that page, watches your Downloads folder and moves the file in for you.

---

## Inside an instance

<img src="screenshots/modpack-content.png" alt="An instance's Content tab" width="760">

Click an instance card to open it. The **Content** tab lists everything installed, with **Mods**, **Resource packs** and **Shaders** in a row at the top. Plain Minecraft (Vanilla) has no Mods list, because it can't run mods: pick a mod loader in the instance's **Settings** tab to add some.

- In a modpack, the filters sort **From the pack**, **Added by you**, **Changed** (you edited a pack file) and **Turned off**.
- The switch on a row turns a mod off without deleting it.
- A padlock means the file belongs to the modpack: it changes only when the pack updates.
- **Check for updates** looks at both sites. **Add mods** and **Add files** put more in.

The **Settings** tab has the name, Minecraft version, loader, memory and window size. Java and JVM arguments are under **Advanced**, which most people never need. The **⋯** menu has the rest: rename, duplicate, export and delete.

---

## Your worlds

The **Worlds** tab of an instance lists its worlds, last played first. Click one to see more:

- **Version warning:** if the world was saved in another Minecraft version, Junction says what opening it here can do.
- **Mods this world uses:** which ones are installed, turned off or missing. Forge and NeoForge worlds keep a full list; with Fabric and Quilt only mods that add game content can be seen. If the world was saved in the same Minecraft version, Junction can install missing mods it finds on Modrinth.
- **Data packs:** turn the world's own packs on or off. Packs that change world generation stay on, to protect the world.
- **Back up** saves the world as a zip. To restore it, unzip it into the saves folder.

Close the game before you change data packs or make a backup.

---

## Updating safely

<img src="screenshots/review-all.png" alt="The update review window" width="760">

Nothing changes until you press **Update**. Pick the version for each mod, untick any you want to skip, and pin a mod to stop it being offered. Replaced files are backed up, so a whole update can be undone.

---

## Downloads you can see

<img src="screenshots/activity.png" alt="The Activity panel" width="760">

The **Activity** button shows progress, speed and time left. You can pause, resume or cancel a download, and finished ones stay listed.

---

## Screenshots

Press **F2** in Minecraft to take a picture. They all show up here, whichever instance you took them in, by month or by instance. Search by file name or instance, and click one to see it large (arrow keys step through, **Esc** closes). Under the large picture, or with a right-click in the grid, you can **copy** it, **show it in its folder** or **delete** it. Deleted pictures go to the Recycle Bin.

---

## Skins

<img src="screenshots/skins.png" alt="The Skins page" width="760">

Pick a cape, add skin files to your **Wardrobe**, import a skin by player name, and switch back to any skin in **History**. **Reset to default skin** puts the standard one back. Your head in the sidebar updates on its own.

---

## Search anything: Ctrl+K

<img src="screenshots/quick-search.png" alt="Quick search" width="760">

Works from every page. Try a mod name, an instance, or a setting like *theme*, *memory* or *java*.

---

## Make it yours

<img src="screenshots/appearance.png" alt="Appearance settings" width="760">

**Settings → Appearance** has ten themes (including Light and OLED Black), an accent colour that works on top of any theme, a background picture, a sidebar on either side, interface size and a choice of font. **Customise…** lets you change every colour, and **Export theme…** / **Import theme…** share a look as a small file.

---

## Settings and your files

<img src="screenshots/settings.png" alt="Settings, Downloads and storage" width="760">

- **Memory:** how much RAM the game may use. The default is sensible; raise it for big modpacks.
- **General:** the start page, which sites to search, and whether beta and alpha versions of mods count as updates.
- **Java:** Junction downloads the right Java for you. Change it only if you know why; the choices are under **Advanced**.
- **Downloads & storage:** parallel downloads, a speed limit, how many update backups to keep, the cache, free space, and **Open** for your data folder.

Your instances, accounts and settings live in `%APPDATA%\Junction\data`. Delete Junction and that folder is still there.

---

## When the game crashes

<img src="screenshots/crash-assistant.png" alt="The Crash Assistant card in the Logs tab" width="760">

Open the instance's **Logs** tab. The **Crash Assistant** card says what most likely caused the crash and how sure it is, with a button for the fix that makes most sense: go back to the version that worked, turn a mod off, change the memory, and so on. **What the logs say** shows the lines behind the answer, and **Copy summary** copies a short text for asking for help, without usernames, tokens or IDs. The card goes away after the game has run without crashing.

**Find the culprit** is offered when the logs don't point to a clear cause and none of your mods changed since the game last worked. Junction turns off half the mods, you press **Play**, and then you answer whether it crashed. This repeats until one mod is left: that one stays off and the rest are turned back on. If the crash doesn't come from a single mod, Junction tells you. You can stop at any time, and mods from a modpack are only turned off, never removed.

---

## When something goes wrong

- **A mod does not show up in the game:** check it matches the instance's Minecraft version and mod loader.
- **The game closes at once:** open the instance's **Logs** tab and read the Crash Assistant card (see [When the game crashes](#when-the-game-crashes)).
- **A download failed:** the Activity panel has a **Retry** button. For a broken modpack, open its **⋯** menu and choose **Repair modpack**.
- **Windows says "Windows protected your PC":** the installer is not code-signed yet. Click **More info, then Run anyway**.
- **Ask for help:** Settings → Help & about → **Copy debug info** gives you text without passwords or tokens to paste into an issue.
