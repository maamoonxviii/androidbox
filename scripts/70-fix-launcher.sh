#!/usr/bin/env bash
# Put every installed app on FLauncher's home screen. FLauncher 0.18.0 records apps installed while it's
# running (or reinstalled, like the patched Stremio) without giving them a category, so they never show.
# Safe to run any time; it only adds missing entries to the "TV Applications" row.
. "$(dirname "$0")/lib.sh"
connect_box
W="$ROOT/.cache/flauncher"; rm -rf "$W"; mkdir -p "$W"
UID_=$(sh_box "su 0 stat -c %u /data/data/me.efesser.flauncher")
sh_box "su 0 sh -c 'am force-stop me.efesser.flauncher; rm -rf /data/local/tmp/fl; mkdir -p /data/local/tmp/fl && cp /data/data/me.efesser.flauncher/app_flutter/db.sqlite* /data/local/tmp/fl/ && chmod -R 777 /data/local/tmp/fl'"
a pull /data/local/tmp/fl/. "$W/" >/dev/null
python -I - "$W/db.sqlite" <<'EOF'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
placed = {r[0] for r in c.execute('select app_package_name from apps_categories')}
tv = c.execute("select id from categories where type=1 order by \"order\" limit 1").fetchone()
cat = tv[0] if tv else 1
nxt = c.execute('select coalesce(max("order"),-1)+1 from apps_categories where category_id=?', (cat,)).fetchone()[0]
added = []
for (pkg,) in c.execute('select package_name from apps where hidden=0').fetchall():
    if pkg not in placed:
        c.execute('insert into apps_categories(category_id,app_package_name,"order") values (?,?,?)', (cat, pkg, nxt)); nxt += 1; added.append(pkg)
c.commit(); c.execute('pragma wal_checkpoint(TRUNCATE)'); c.execute('pragma journal_mode=delete'); c.close()
print('Added to home screen:', ', '.join(added) or 'nothing missing')
EOF
a push "$W/db.sqlite" /data/local/tmp/fl/db.sqlite >/dev/null
sh_box "su 0 sh -c 'D=/data/data/me.efesser.flauncher/app_flutter; rm -f \$D/db.sqlite-wal \$D/db.sqlite-shm; cp /data/local/tmp/fl/db.sqlite \$D/db.sqlite; chown $UID_:$UID_ \$D/db.sqlite; chmod 600 \$D/db.sqlite; restorecon \$D/db.sqlite; rm -rf /data/local/tmp/fl; input keyevent 3'" >/dev/null
echo "Done."
