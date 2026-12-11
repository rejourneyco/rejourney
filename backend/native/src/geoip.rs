use std::{
    fs::{self, File, Metadata},
    io::{self, Read},
    net::IpAddr,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::SystemTime,
};

use maxminddb::{Reader, geoip2};

use crate::GeoIpLookup;

const MAX_DATABASE_BYTES: u64 = 128 * 1024 * 1024;

#[derive(PartialEq, Eq)]
struct FileIdentity {
    bytes: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    device_and_inode: (u64, u64),
}

impl FileIdentity {
    fn new(metadata: &Metadata) -> Self {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;

        Self {
            bytes: metadata.len(),
            modified: metadata.modified().ok(),
            #[cfg(unix)]
            device_and_inode: (metadata.dev(), metadata.ino()),
        }
    }
}

struct CachedDatabase {
    path: PathBuf,
    identity: FileIdentity,
    reader: Arc<Reader<Vec<u8>>>,
}

static DATABASE: Mutex<Option<CachedDatabase>> = Mutex::new(None);

fn open_database(path: &Path) -> io::Result<Arc<Reader<Vec<u8>>>> {
    let metadata = fs::metadata(path)?;
    if !metadata.is_file() || metadata.len() > MAX_DATABASE_BYTES {
        return Err(io::Error::other(
            "MMDB file is outside the native cache budget",
        ));
    }
    let identity = FileIdentity::new(&metadata);
    let mut cache = DATABASE
        .lock()
        .map_err(|_| io::Error::other("MMDB cache unavailable"))?;
    if let Some(cached) = cache
        .as_ref()
        .filter(|cached| cached.path == path && cached.identity == identity)
    {
        return Ok(Arc::clone(&cached.reader));
    }

    let file = File::open(path)?;
    if identity != FileIdentity::new(&file.metadata()?) {
        return Err(io::Error::other("MMDB file changed before loading"));
    }
    let mut bytes = Vec::with_capacity(identity.bytes as usize);
    (&file)
        .take(MAX_DATABASE_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 != identity.bytes || identity != FileIdentity::new(&file.metadata()?) {
        return Err(io::Error::other("MMDB file changed while loading"));
    }
    let reader = Arc::new(Reader::from_source(bytes).map_err(io::Error::other)?);
    *cache = Some(CachedDatabase {
        path: path.to_path_buf(),
        identity,
        reader: Arc::clone(&reader),
    });
    Ok(reader)
}

fn lookup_text(value: Option<&str>) -> Option<String> {
    // mmdblookup prints strings inside quotes and the JS adapter takes the
    // contents up to the first closing quote. Match its trimming and nil check.
    let value = value.filter(|value| !value.contains("<nil>"))?;
    let text = value.split('"').next()?.trim_matches(|ch| {
        matches!(ch, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
    });
    (!text.is_empty()).then(|| text.to_owned())
}

fn lookup_coordinate(value: Option<f64>) -> Option<f64> {
    // libmaxminddb's CLI prints six decimal places before JS parses the value.
    let value = value.filter(|value| value.is_finite())?;
    format!("{value:.6}").parse().ok()
}

pub fn lookup(path: &Path, ip: &str) -> io::Result<Option<GeoIpLookup>> {
    let ip: IpAddr = ip.parse().map_err(io::Error::other)?;
    let reader = open_database(path)?;
    let entry = reader.lookup(ip).map_err(io::Error::other)?;
    let Some(city) = entry.decode::<geoip2::City>().map_err(io::Error::other)? else {
        return Ok(None);
    };
    Ok(Some(GeoIpLookup {
        country_code: lookup_text(city.country.iso_code),
        city: lookup_text(city.city.names.english),
        region: lookup_text(
            city.subdivisions
                .first()
                .and_then(|subdivision| subdivision.iso_code),
        ),
        latitude: lookup_coordinate(city.location.latitude),
        longitude: lookup_coordinate(city.location.longitude),
        timezone: lookup_text(city.location.time_zone),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_cli_string_and_coordinate_formatting() {
        assert_eq!(
            lookup_text(Some("\u{feff} Montréal  ")).as_deref(),
            Some("Montréal")
        );
        assert_eq!(lookup_text(Some("A \"quoted\" name")).as_deref(), Some("A"));
        assert_eq!(lookup_text(Some("A <nil> value")), None);
        assert_eq!(lookup_coordinate(Some(-12.1234567)), Some(-12.123457));
        assert_eq!(lookup_coordinate(Some(0.0)), Some(0.0));
        assert_eq!(lookup_coordinate(Some(f64::INFINITY)), None);
    }
}
