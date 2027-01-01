# Capacitor CLI uses tar only during mobile builds. The archive reader is absent from the app.
def known_tar: [
  "GHSA-25mm-r35j-6hgm", "GHSA-2h56-6pjq-xv8m", "GHSA-343g-5v7x-x325",
  "GHSA-3wwj-8j6r-q339", "GHSA-4pf9-5fpx-xmr6", "GHSA-5mp5-f8vr-fwgg",
  "GHSA-5qxq-cgm8-6j7r", "GHSA-5vw7-xqq4-x9hg", "GHSA-6wwr-g865-f46r",
  "GHSA-72fp-85cc-g945", "GHSA-7c32-79xj-j3jp", "GHSA-8282-h5g3-523j",
  "GHSA-844h-fxvq-x544", "GHSA-9239-v992-p74f", "GHSA-98v3-7xjr-fg83",
  "GHSA-9hmx-4f52-v64x", "GHSA-9pfw-68pj-348w", "GHSA-ffhw-4r4q-5cwv",
  "GHSA-fv35-hr65-fh5c", "GHSA-gvrf-jx37-rjv5", "GHSA-hjrx-998g-jwmr",
  "GHSA-hqgx-p3r3-2cfg", "GHSA-jmj2-9c5q-vw73", "GHSA-mhqm-9wj8-w7r4",
  "GHSA-mpg7-vg3p-wc3m", "GHSA-p4w4-63wp-74wq", "GHSA-p96f-8xj2-g85p",
  "GHSA-q375-c72j-q2hj", "GHSA-qm2x-gh7j-rqqf", "GHSA-qv2w-fc3h-pm27",
  "GHSA-rgjp-p5j7-w36x", "GHSA-wpwg-r92p-fjjh", "GHSA-xm6h-2993-3ch9"
];

# Capacitor CLI uses glob directly and via rimraf for build files. Neither ships in the app.
def known_glob: ["GHSA-ph72-6qx5-m2gq", "GHSA-w4g8-mp59-hhc3"];

def reviewed($name; $version; $ids):
  $lock[0].packages["node_modules/" + $name] as $pkg |
  $pkg.dev == true and $pkg.version == $version and
  .nodes == ["node_modules/" + $name] and
  (.via | length > 0) and all(.via[];
    if $name == "rimraf" then . == "glob"
    else .name == $name and (.url as $url | any($ids[]; $url == "https://github.com/advisories/" + .))
    end);

.error == null and .auditReportVersion == 2 and
(.vulnerabilities | type == "object" and length > 0) and
all(.vulnerabilities | to_entries[];
  if .key == "tar" then .value | reviewed("tar"; "7.5.24"; known_tar)
  elif .key == "glob" then .value | reviewed("glob"; "14.0.9"; known_glob)
  elif .key == "rimraf" then .value | reviewed("rimraf"; "6.1.4"; [])
  else false end)
