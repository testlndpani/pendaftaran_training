/**
 * =========================================================================
 * code.gs - REST API Pendaftaran Pelatihan L&D (Google Apps Script)
 * Spreadsheet: "Pendaftaran Training LnD Pani"
 * =========================================================================
 * Sheet "Jadwal Pelatihan" (A-N): ID_Jadwal, START, END, Duration_Day,
 *   Duration_Hour, Start Hour, AGENDA, PIC, ROOM, BATCH, Kuota, Sisa Kuota, STATUS, Deskripsi
 * Sheet "Data Pendaftaran" (A-O): Timestamp, ID_Booking, Id_Karyawan,
 *   Nama_Karyawan, No_HP, Jabatan, Departement, Perusahaan, ID_Jadwal,
 *   Nama_Pelatihan, Tanggal_Mulai, Tanggal_Selesai, PIC_Pendaftaran, Validasi, Link_Dokumen
 *
 * Folder Google Drive: dikonfigurasi melalui Script Properties (DRIVE_FOLDER_ID)
 *
 * KODE ERROR (field "code" pada response):
 *  E_BUSY, E_PAYLOAD_KOSONG, E_JSON_INVALID, E_SHEET_JADWAL, E_SHEET_DAFTAR,
 *  E_PESERTA_KOSONG, E_PESERTA_TERLALU_BANYAK, E_JADWAL_KOSONG, E_PIC_KOSONG,
 *  E_JADWAL_TIDAK_ADA, E_JADWAL_DITUTUP, E_KUOTA_PENUH, E_KUOTA_KURANG,
 *  E_VALIDASI, E_SERVER
 *
 * ---- PENCATATAN KOMPETENSI KARYAWAN (self-service) ----
 * GET  ?action=competencies  -> daftar nama kompetensi (sheet "Master_Competency", kolom C)
 * POST {action:"submit_competency", ...} -> simpan 1 baris per kompetensi ke sheet
 *   "Submit_Manpower_Competency" (A-M): Timestamp, ID_Submit, NIK_NoHP, Nama, Departemen,
 *   Jabatan, Position_Title, Nama_Kompetensi, Tanggal_Pelatihan, Bulan_Pelatihan,
 *   Tahun_Pelatihan, Nama_File, Link_Dokumen
 *   Tanggal pelatihan & dokumen bersifat OPSIONAL. Lampiran (JPG/PDF, maks 2 MB) disimpan ke folder Drive
 *   yang dikonfigurasi di Script Properties (COMPETENCY_FOLDER_ID)
 *   dengan nama: NIK/NOHP_NAMA KOMPETENSI_BULAN_TAHUN.ext (bulan & tahun dilewati bila tanggal kosong)
 *   Kode error tambahan: E_KOMPETENSI_MASTER, E_DRIVE
 *
 * DEPLOY ULANG: Terapkan > Kelola penerapan > Edit (pensil) > Versi baru > Terapkan
 * =========================================================================
 */
var SHEET_JADWAL = "Jadwal Pelatihan";
var SHEET_ATMP = "ATMP";
var SHEET_PENDAFTARAN = "Data Pendaftaran";
var SHEET_EXTERNAL_SCHEDULE = "External_Training_Schedule";
var SHEET_AGENDA_LUAR = "AGENDA_DILUAR_TRAINING";
var SHEET_EXTERNAL_MANPOWER = "External_Training_Manpower";
var SHEET_ROOM_LIST = "roomList";
var SHEET_ROOMS_USE = "roomsUse";

// Konfigurasi ID & Auth wajib via Script Properties (tidak ada ID hardcoded di kode)
var PROP_SPREADSHEET_ID = "SPREADSHEET_ID";
var PROP_DRIVE_FOLDER_ID = "DRIVE_FOLDER_ID";
var PROP_COMPETENCY_FOLDER_ID = "COMPETENCY_FOLDER_ID";
var PROP_ADMIN_ACCOUNTS = "ADMIN_ACCOUNTS_JSON";
var PROP_TOKEN_SECRET = "AUTH_TOKEN_SECRET";
var PROP_TOKEN_VERSION = "AUTH_TOKEN_VERSION";
var ADMIN_TOKEN_TTL_MS = 2 * 60 * 60 * 1000; // Token sesi admin berlaku 2 jam

var DEFAULT_COMPANY = "PT Pani Bersama Tambang";
var MAX_PESERTA = 50;
var HEADERS = ["Timestamp", "ID_Booking", "Id_Karyawan", "Nama_Karyawan", "No_HP", "Jabatan",
  "Departement", "Perusahaan", "ID_Jadwal", "Nama_Pelatihan", "Tanggal_Mulai_Pelatihan",
  "Tanggal_Selesai_Pelatihan", "PIC_Pendaftaran", "Validasi", "Link_Dokumen"];

function requireConfigId_(propKey, label) {
  var val = "";
  try { val = str(PropertiesService.getScriptProperties().getProperty(propKey)); } catch (e) {}
  if (!val) throw new Error(label + " (" + propKey + ") belum diset di Script Properties. Jalankan setSecurityResourceIds(...) di editor Apps Script.");
  return val;
}
function getDriveFolderId() { return requireConfigId_(PROP_DRIVE_FOLDER_ID, "Folder Drive pendaftaran"); }
function getCompetencyFolderId() { return requireConfigId_(PROP_COMPETENCY_FOLDER_ID, "Folder Drive kompetensi"); }

/* ------------------------------ Helper ------------------------------ */
function getSpreadsheet() {
  try {
    var configuredId = str(PropertiesService.getScriptProperties().getProperty(PROP_SPREADSHEET_ID));
    if (configuredId) return SpreadsheetApp.openById(configuredId);
  } catch (eProp) {}
  try { var a = SpreadsheetApp.getActiveSpreadsheet(); if (a) return a; } catch (e) {}
  throw new Error("SPREADSHEET_ID belum diset di Script Properties dan skrip tidak terikat ke spreadsheet aktif.");
}
function jsonOut(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
function fail(code, message, extra) {
  var o = { status: "error", code: code, message: message };
  if (extra) for (var k in extra) o[k] = extra[k];
  return jsonOut(o);
}
function str(v) { return String(v == null ? "" : v).trim(); }
function fmtDate(v, tz) {
  if (!v) return "";
  if (v instanceof Date) return isNaN(v.getTime()) ? "" : Utilities.formatDate(v, tz, "dd-MMM-yyyy");
  return str(v);
}
function isoDate(v, tz) {
  if (v instanceof Date && !isNaN(v.getTime())) return Utilities.formatDate(v, tz, "yyyy-MM-dd");
  return str(v);
}
function isClosed(s) { return /tutup|selesai|closed|batal|cancel/i.test(s); }
function isRejected(s) { return /ditolak|batal|reject/i.test(s); }
function isRequestRegistrationRow(row, requestId) {
  var rowId = str(row[8]);
  if (rowId && rowId.toLowerCase() === requestId.toLowerCase()) return true;
  var legacyRequest = /^REQ-(.+)$/i.exec(requestId);
  return !rowId && legacyRequest && str(row[1]).toLowerCase() === legacyRequest[1].toLowerCase();
}

/**
 * Mengecek apakah pendaftaran pelatihan telah mencapai batas penutupan H-1.
 * Batas Cut-Off: 12 jam sebelum pergantian hari menuju Hari H (yaitu H-1 pukul 12:00:00 siang).
 */
function isRegistrationClosedH1(startRaw, tz) {
  if (!startRaw) return false;
  var sDate = null;
  if (startRaw instanceof Date && !isNaN(startRaw.getTime())) {
    sDate = startRaw;
  } else {
    var s = String(startRaw).trim();
    var mIso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (mIso) {
      sDate = new Date(parseInt(mIso[1], 10), parseInt(mIso[2], 10) - 1, parseInt(mIso[3], 10));
    } else {
      var p = Date.parse(s);
      if (!isNaN(p)) sDate = new Date(p);
    }
  }
  if (!sDate || isNaN(sDate.getTime())) return false;

  var targetTz = tz || "Asia/Jakarta";
  var startStr = Utilities.formatDate(sDate, targetTz, "yyyy-MM-dd");
  var startParts = startStr.split("-");
  var startYear = parseInt(startParts[0], 10);
  var startMonth = parseInt(startParts[1], 10) - 1;
  var startDay = parseInt(startParts[2], 10);

  // Waktu saat ini di zona waktu target
  var nowStr = Utilities.formatDate(new Date(), targetTz, "yyyy-MM-dd HH:mm:ss");
  var nowParts = nowStr.split(" ");
  var nowDateParts = nowParts[0].split("-");
  var nowTimeParts = nowParts[1].split(":");

  var nowTimestamp = new Date(
    parseInt(nowDateParts[0], 10),
    parseInt(nowDateParts[1], 10) - 1,
    parseInt(nowDateParts[2], 10),
    parseInt(nowTimeParts[0], 10),
    parseInt(nowTimeParts[1], 10),
    parseInt(nowTimeParts[2], 10)
  ).getTime();

  // Pergantian hari menuju Hari H: tanggal mulai pukul 00:00:00
  // 12 jam sebelum pergantian hari = H-1 pukul 12:00:00 siang
  var startMidnight = new Date(startYear, startMonth, startDay, 0, 0, 0).getTime();
  var cutoffTimestamp = startMidnight - (12 * 60 * 60 * 1000);

  return nowTimestamp >= cutoffTimestamp;
}

function isRegistrationLocked(status, startRaw, tz) {
  if (isClosed(status)) return true;
  return isRegistrationClosedH1(startRaw, tz);
}
function normValidasi(v) {
  var s = str(v);
  if (!s || /^(ok|valid|tervalidasi|approved|disetujui)$/i.test(s)) return "OK";
  if (/menunggu|pending/i.test(s)) return "Menunggu Validasi";
  return s;
}
function maskFromEnd(v, maxMask) {
  var s = str(v);
  if (!s || s === "-") return "-";
  var len = s.length;
  if (len <= 2) return s.charAt(0) + (len === 2 ? "\u2022" : "");
  if (len === 3) return s.slice(0, 2) + "\u2022";
  if (len <= 5) return s.slice(0, len - 2) + "\u2022\u2022";
  if (s.slice(-1) === ")") {
    var lp = s.lastIndexOf("(");
    if (lp !== -1 && lp < len - 2) {
      var ins = s.slice(lp + 1, -1);
      return s.slice(0, lp + 1) + ins.charAt(0) + new Array(ins.length).join("\u2022") + ")";
    }
  }
  var k = maxMask || (len >= 9 ? 3 : 2);
  var keep = Math.max(2, len - k);
  var dots = new Array(len - keep + 1).join("\u2022");
  return s.slice(0, keep) + dots;
}

/** Menyamarkan nomor HP menjadi format aman seperti 0812****90. */
function maskPhone(v) {
  var digits = String(v == null ? "" : v).replace(/[^\d+]/g, "");
  if (!digits || digits.length < 7) return digits ? maskFromEnd(digits, 2) : "";
  var prefixLen = digits.charAt(0) === "+" ? 5 : 4;
  if (digits.length <= prefixLen + 2) return digits.slice(0, 2) + "****";
  var stars = new Array(Math.max(4, digits.length - prefixLen - 2) + 1).join("*");
  return digits.slice(0, prefixLen) + stars + digits.slice(-2);
}

/** Menyamarkan nomor HP yang terselip di dalam teks bebas (mis. "PIC (0812xxxx)" atau deskripsi). */
function maskPhonesInText(text) {
  var s = str(text);
  if (!s) return "";
  return s.replace(/(\+?62|0)8[\d\s\-().]{6,14}\d/g, function (m) {
    return maskPhone(m);
  });
}

/** Masking kuat untuk nama/departemen/jabatan pada output publik: hanya tampilkan inisial tiap kata. */
function maskNameInitials(v) {
  var s = str(v);
  if (!s || s === "-") return "-";
  return s.split(/\s+/).map(function (word) {
    if (!word) return "";
    if (word.length === 1) return "\u2022";
    var dots = new Array(Math.min(6, Math.max(2, word.length - 1)) + 1).join("\u2022");
    return word.charAt(0) + dots;
  }).join(" ");
}

/** Masking kuat untuk ID karyawan / ID booking pada output publik (maks 2 karakter awal). */
function maskIdStrong(v) {
  var s = str(v);
  if (!s || s === "-") return "-";
  if (s.length <= 2) return s.charAt(0) + "\u2022";
  var keep = s.length >= 6 ? 2 : 1;
  var dots = new Array(Math.min(6, Math.max(3, s.length - keep)) + 1).join("\u2022");
  return s.slice(0, keep) + dots;
}

/** Masking nama + nomor HP pada kolom PIC untuk output publik. */
function maskPicDisplay(v) {
  var s = str(v);
  if (!s || s === "-") return "-";
  var m = /^([^()]+)\(([^)]+)\)(.*)$/.exec(s);
  if (m) {
    var namePart = maskNameInitials(m[1]);
    var inner = str(m[2]);
    var phonePart = /(\+?62|0)8[\d\s\-().]{6,14}\d/.test(inner) ? maskPhone(inner) : maskIdStrong(inner);
    return namePart + " (" + phonePart + ")";
  }
  if (/(\+?62|0)8[\d\s\-().]{6,14}\d/.test(s)) return maskPhonesInText(s);
  return maskNameInitials(s);
}

/** Membangun objek peserta ter-mask untuk endpoint publik (tanpa No HP, nama lengkap, atau link dokumen). */
function buildPublicParticipantObj_(ts, idBook, idKar, nama, jabatan, dept, perusahaan, idJad, namaPel, pic, validasi) {
  return {
    timestamp: ts,
    id_booking: maskIdStrong(idBook),
    id_karyawan: maskIdStrong(idKar),
    nama_karyawan: maskNameInitials(nama),
    jabatan: maskNameInitials(jabatan),
    departement: maskNameInitials(dept),
    perusahaan: maskNameInitials(perusahaan || "-"),
    id_jadwal: idJad,
    nama_pelatihan: namaPel,
    pic_pendaftaran: maskPicDisplay(pic),
    pic: maskPicDisplay(pic),
    validasi: validasi
  };
}

/* ------------------------------ CacheService (Chunked <= 85KB) ------------------------------ */
var READ_CACHE_KEYS = [
  "PUB_SCHEDULE_V2",
  "PUB_PARTICIPANTS_V2",
  "PUB_EXTERNAL_V2",
  "PUB_ROOMS_V2",
  "PUB_ATMP_PUBLIC_V2"
];
var READ_CACHE_TTL_SEC = 180; // 3 menit

function cacheGetJson(baseKey) {
  try {
    var cache = CacheService.getScriptCache();
    var metaRaw = cache.get(baseKey + "_meta");
    if (!metaRaw) return null;
    var meta = JSON.parse(metaRaw);
    var count = Number(meta && meta.chunks) || 0;
    if (count < 1 || count > 20) return null;
    var keys = [];
    for (var i = 0; i < count; i++) keys.push(baseKey + "_" + i);
    var map = cache.getAll(keys);
    var joined = "";
    for (var j = 0; j < keys.length; j++) {
      if (!map[keys[j]]) return null;
      joined += map[keys[j]];
    }
    return JSON.parse(joined);
  } catch (e) {
    return null;
  }
}

function cachePutJson(baseKey, obj, ttlSec) {
  try {
    var raw = JSON.stringify(obj);
    var chunkSize = 85000;
    var count = Math.ceil(raw.length / chunkSize);
    if (count > 20) return;
    var toPut = {};
    toPut[baseKey + "_meta"] = JSON.stringify({ chunks: count });
    for (var i = 0; i < count; i++) {
      toPut[baseKey + "_" + i] = raw.slice(i * chunkSize, (i + 1) * chunkSize);
    }
    CacheService.getScriptCache().putAll(toPut, ttlSec || READ_CACHE_TTL_SEC);
  } catch (e) {}
}

function invalidatePublicReadCaches() {
  try {
    var cache = CacheService.getScriptCache();
    var keys = [];
    READ_CACHE_KEYS.forEach(function (k) {
      keys.push(k + "_meta");
      for (var i = 0; i < 6; i++) keys.push(k + "_" + i);
    });
    cache.removeAll(keys);
  } catch (e) {}
}

/**
 * Menyimpan lampiran Base64 (PDF) ke folder Google Drive L&D Pani secara PRIVAT.
 * Akses publik ANYONE_WITH_LINK dihapus; file hanya dapat dibuka pemilik atau via endpoint admin terautentikasi.
 */
function saveFileToDrive(base64Data, originalFileName, mimeType, idBooking) {
  if (!base64Data || !originalFileName) return "";
  try {
    var folderId = getDriveFolderId();
    var folder = DriveApp.getFolderById(folderId);
    if (!folder) {
      Logger.log("Folder Google Drive tidak ditemukan dengan ID: " + folderId);
      return "";
    }
    var cleanName = originalFileName.replace(/[^a-zA-Z0-9._\-]/g, "_");
    var fileName = (idBooking ? idBooking + "_" : "") + cleanName;
    var decoded = Utilities.base64Decode(base64Data);
    var blob = Utilities.newBlob(decoded, mimeType || "application/pdf", fileName);
    var file = folder.createFile(blob);
    file.setDescription("Lampiran dokumen pendaftaran pelatihan - Booking ID: " + (idBooking || "-"));
    try {
      file.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.NONE);
    } catch (eShare) {
      Logger.log("Info sharing file: " + eShare);
    }
    return file.getUrl();
  } catch (err) {
    Logger.log("Gagal menyimpan file ke Drive: " + err);
    return "";
  }
}

/**
 * Jalankan fungsi ini sekali di Google Apps Script Editor jika ingin menguji izin akses Drive (Review Permissions).
 */
function testDriveAccess() {
  try {
    var folder = DriveApp.getFolderById(getDriveFolderId());
    var msg = "Akses Google Drive Berhasil! Nama Folder: " + folder.getName();
    Logger.log(msg);
    return msg;
  } catch (e) {
    var err = "Gagal mengakses Drive: " + e;
    Logger.log(err);
    return err;
  }
}

/** Baris data pertama: 1 jika sheet TIDAK punya header, 2 jika ada header. */
function firstDataRow(sh) {
  if (sh.getLastRow() === 0) return 1;
  var a = sh.getRange(1, 1).getValue(), s = str(a);
  return (a instanceof Date || /^\d{4}-\d{2}-\d{2}/.test(s)) ? 1 : 2;
}
function ensureHeader(sh) {
  if (sh.getLastRow() === 0) { sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]); return; }
  if (firstDataRow(sh) === 1) {
    sh.insertRowBefore(1);
    sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
    return;
  }
  // Tambah kolom jika belum ada (misal kolom ke-15: Link_Dokumen)
  var lastCol = sh.getLastColumn();
  if (lastCol < HEADERS.length) {
    for (var c = lastCol + 1; c <= HEADERS.length; c++) {
      sh.getRange(1, c).setValue(HEADERS[c - 1]);
    }
  }
}
function readPendaftaran(sh) {
  var start = firstDataRow(sh), last = sh.getLastRow();
  if (last < start) return [];
  var cols = Math.max(HEADERS.length, sh.getLastColumn());
  return sh.getRange(start, 1, last - start + 1, cols).getValues().filter(function (r) {
    return str(r[1]) || str(r[2]) || str(r[3]);
  });
}
function parseGasStartHour(val, tz) {
  if (val == null || val === "") return { formatted: "", minutes: 9999 };

  if (val instanceof Date && !isNaN(val.getTime())) {
    var h = val.getHours();
    var m = val.getMinutes();
    var hStr = (h < 10 ? "0" : "") + h;
    var mStr = (m < 10 ? "0" : "") + m;
    return { formatted: hStr + ":" + mStr, minutes: h * 60 + m };
  }

  if (typeof val === "number" && val > 0 && val < 1) {
    var totalMin = Math.round(val * 24 * 60);
    var hNum = Math.floor(totalMin / 60) % 24;
    var mNum = totalMin % 60;
    var hS = (hNum < 10 ? "0" : "") + hNum;
    var mS = (mNum < 10 ? "0" : "") + mNum;
    return { formatted: hS + ":" + mS, minutes: hNum * 60 + mNum };
  }

  if (typeof val === "number" && val >= 1 && val <= 24) {
    var hInt = Math.floor(val) % 24;
    var hIStr = (hInt < 10 ? "0" : "") + hInt;
    return { formatted: hIStr + ":00", minutes: hInt * 60 };
  }

  var s = String(val).trim();
  var match = s.match(/(\d{1,2})[:.](\d{2})/);
  if (match) {
    var hour = parseInt(match[1], 10);
    var min = parseInt(match[2], 10);
    var hourStr = (hour < 10 ? "0" : "") + hour;
    var minStr = (min < 10 ? "0" : "") + min;
    return { formatted: hourStr + ":" + minStr, minutes: hour * 60 + min };
  }

  var singleMatch = s.match(/^(\d{1,2})(?:\s*wib)?$/i);
  if (singleMatch) {
    var sh = parseInt(singleMatch[1], 10);
    if (sh >= 0 && sh <= 24) {
      var shStr = (sh < 10 ? "0" : "") + sh;
      return { formatted: shStr + ":00", minutes: sh * 60 };
    }
  }

  return { formatted: s, minutes: 9999 };
}

function loadJadwal(sh, tz) {
  var last = sh.getLastRow(), out = [];
  if (last <= 1) return out;
  var lastCol = Math.max(14, sh.getLastColumn());
  var headerVals = sh.getRange(1, 1, 1, lastCol).getValues()[0];

  function findCol(regex, defIdx) {
    for (var c = 0; c < headerVals.length; c++) {
      if (regex.test(str(headerVals[c]))) return c;
    }
    return defIdx;
  }

  var cId = findCol(/^(id_jadwal|id)/i, 0);
  var cStart = findCol(/^start$/i, 1);
  var cEnd = findCol(/^end$/i, 2);
  var cDDay = findCol(/^(duration_day|durasi_hari)/i, 3);
  var cDHour = findCol(/^(duration_hour|durasi_jam)/i, 4);
  var cStartHour = findCol(/^(start[\s_]?hour|jam[\s_]?mulai|waktu[\s_]?mulai)/i, 5);
  var hasStartHour = (cStartHour !== -1);
  var cAgenda = findCol(/^(agenda|nama_pelatihan|pelatihan|program)/i, hasStartHour ? 6 : 5);
  var cPic = findCol(/^(pic|instruktur|trainer)/i, hasStartHour ? 7 : 6);
  var cRoom = findCol(/^(room|ruangan)/i, hasStartHour ? 8 : 7);
  var cBatch = findCol(/^(batch|angkatan)/i, hasStartHour ? 9 : 8);
  var cKuota = findCol(/^(kuota|quota)/i, hasStartHour ? 10 : 9);
  var cSisa = findCol(/^(sisa[\s_]?kuota|sisa)/i, hasStartHour ? 11 : 10);
  var cStatus = findCol(/^status(?![\s_]*jadwal)/i, hasStartHour ? 12 : 11);
  var cDesc = findCol(/^(deskripsi|desc)/i, hasStartHour ? 13 : 12);
  var cStatusJadwal = findCol(/^(status[\s_]?jadwal|realisasi|keterangan[\s_]?jadwal)/i, -1);
  var cPlanStart = findCol(/^(plan[\s_]?start|tanggal[\s_]?rencana|jadwal[\s_]?awal|start[\s_]?awal)/i, -1);
  var cPlanEnd = findCol(/^(plan[\s_]?end|tanggal[\s_]?selesai[\s_]?rencana|end[\s_]?awal)/i, -1);

  var v = sh.getRange(2, 1, last - 1, lastCol).getValues();
  for (var i = 0; i < v.length; i++) {
    var r = v[i], id = str(r[cId]), agenda = str(r[cAgenda]);
    if (!id && !agenda) continue;
    var rawHour = (cStartHour !== -1 && cStartHour < r.length) ? r[cStartHour] : "";
    var parsedH = parseGasStartHour(rawHour, tz);
    var deskripsi = str(r[cDesc]);
    var roomBooking = /^\[BOOKING RUANGAN\]/i.test(deskripsi);
    var usageMatch = deskripsi.match(/Kegunaan:\s*(Non-Training|Training)/i);
    var linkedMatch = deskripsi.match(/Terkait Jadwal:\s*([^;\r\n]+)/i);
    var bookingDurationMatch = deskripsi.match(/Durasi Booking:\s*([\d.]+)\s*jam/i);

    out.push({
      row: i + 2,
      id: id,
      startRaw: r[cStart],
      endRaw: r[cEnd],
      dDay: str(r[cDDay]),
      dHour: str(r[cDHour]),
      startHour: parsedH.formatted,
      startMinutes: parsedH.minutes,
      agenda: agenda,
      pic: str(r[cPic]),
      room: str(r[cRoom]),
      batch: str(r[cBatch]),
      kuota: Number(r[cKuota]) || 0,
      sisaRaw: r[cSisa],
      status: str(r[cStatus]),
      deskripsi: deskripsi,
      isRoomBooking: roomBooking,
      usageType: usageMatch ? usageMatch[1].toLowerCase().replace("-", "_") : "",
      linkedScheduleId: linkedMatch ? str(linkedMatch[1]) : "",
      bookingDuration: bookingDurationMatch ? Number(bookingDurationMatch[1]) : 0,
      statusJadwal: cStatusJadwal !== -1 ? str(r[cStatusJadwal]) : "",
      planStartRaw: cPlanStart !== -1 ? r[cPlanStart] : "",
      planEndRaw: cPlanEnd !== -1 ? r[cPlanEnd] : ""
    });
  }
  return out;
}
function countByJadwal(regs) {
  var m = {};
  regs.forEach(function (r) {
    if (isRejected(str(r[13]))) return;
    var idJ = str(r[8]);
    if (idJ) {
      m[idJ] = (m[idJ] || 0) + 1;
    } else {
      var alt = str(r[9]);
      if (alt) m[alt] = (m[alt] || 0) + 1;
    }
  });
  return m;
}
/** Sisa kursi = nilai terkecil antara kolom "Sisa Kuota" dan (Kuota - pendaftar riil). */
function computeSisa(j, counts) {
  var terdaftar = (j.id && counts[j.id] !== undefined) ? counts[j.id] : (counts[j.agenda] || 0);
  var byCount = Math.max(0, j.kuota - terdaftar);
  var raw = j.sisaRaw;
  if (raw !== "" && raw != null && !isNaN(Number(raw))) return Math.max(0, Math.min(Number(raw), byCount));
  return byCount;
}

/**
 * Menghitung durasi pelatihan secara cerdas dan aman (mencegah nilai negatif seperti -411).
 * Mengacu pada standar jam kerja pelatihan Pani Gold Project: 8 Jam/Hari (misal 40 Jam = 5 Hari).
 */
function computeSmartDuration(dDay, dHour, startRaw, endRaw) {
  var dDayNum = parseInt(dDay, 10);
  var dHourNum = parseInt(dHour, 10);

  // Jika dHour valid (misal 40), dan dDay tidak valid / negatif (< 1 seperti -411)
  if ((isNaN(dDayNum) || dDayNum <= 0) && !isNaN(dHourNum) && dHourNum > 0) {
    dDayNum = Math.ceil(dHourNum / 8); // 40 jam = 5 hari
  }

  // Jika dDay masih belum valid, hitung dari selisih tanggal
  if ((isNaN(dDayNum) || dDayNum <= 0) && (startRaw instanceof Date) && (endRaw instanceof Date)) {
    var diff = Math.round((endRaw.getTime() - startRaw.getTime()) / 86400000);
    dDayNum = Math.abs(diff) + 1;
  }

  if (isNaN(dHourNum) || dHourNum <= 0) {
    if (!isNaN(dDayNum) && dDayNum > 0) dHourNum = dDayNum * 8;
  }

  if (!isNaN(dDayNum) && dDayNum > 0 && !isNaN(dHourNum) && dHourNum > 0) {
    return dDayNum + " Hari (" + dHourNum + " Jam)";
  }
  if (!isNaN(dDayNum) && dDayNum > 0) return dDayNum + " Hari";
  if (!isNaN(dHourNum) && dHourNum > 0) return dHourNum + " Jam";
  return str(dDay) || str(dHour) || "5 Hari (40 Jam)";
}

/**
 * Memastikan tanggal mulai dan selesai valid serta berurutan logis (START <= END).
 */
function sanitizeJadwalDates(startRaw, endRaw, dHour, tz) {
  var sDate = (startRaw instanceof Date && !isNaN(startRaw.getTime())) ? startRaw : null;
  var eDate = (endRaw instanceof Date && !isNaN(endRaw.getTime())) ? endRaw : null;

  if (!sDate && startRaw) {
    var pS = Date.parse(str(startRaw));
    if (!isNaN(pS)) sDate = new Date(pS);
  }
  if (!eDate && endRaw) {
    var pE = Date.parse(str(endRaw));
    if (!isNaN(pE)) eDate = new Date(pE);
  }

  // Koreksi jika tanggal selesai mendahului tanggal mulai (misal start Nov 2026 vs end Sep 2025)
  if (sDate && eDate && eDate.getTime() < sDate.getTime()) {
    var h = parseInt(dHour, 10) || 40;
    var days = Math.max(1, Math.ceil(h / 8));
    
    if (sDate.getFullYear() > eDate.getFullYear()) {
      eDate = new Date(sDate.getTime() + (days - 1) * 86400000);
    } else {
      var tmp = sDate; sDate = eDate; eDate = tmp;
    }
  }

  return {
    start: sDate ? Utilities.formatDate(sDate, tz, "dd-MMM-yyyy") : fmtDate(startRaw, tz),
    end: eDate ? Utilities.formatDate(eDate, tz, "dd-MMM-yyyy") : fmtDate(endRaw, tz)
  };
}

/**
 * Jalankan fungsi ini sekali di Apps Script Editor jika Anda ingin otomatis merapikan tanggal & durasi
 * pada sheet "Jadwal Pelatihan" Google Sheets menjadi konsisten 5 Hari (40 Jam).
 */
function fixJadwalSpreadsheet() {
  var ss = getSpreadsheet();
  var shJ = ss.getSheetByName(SHEET_JADWAL);
  if (!shJ) return "Sheet '" + SHEET_JADWAL + "' tidak ditemukan";
  
  var last = shJ.getLastRow();
  if (last <= 1) return "Tidak ada data jadwal";
  
  var lastCol = Math.max(14, shJ.getLastColumn());
  var range = shJ.getRange(2, 1, last - 1, lastCol);
  var values = range.getValues();
  var updated = 0;
  
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var id = str(row[0]);
    if (!id) continue;
    
    var sVal = row[1], eVal = row[2];
    var dHour = parseInt(row[4], 10) || 40;
    var durDays = Math.max(1, Math.ceil(dHour / 8));
    
    var sDate = (sVal instanceof Date && !isNaN(sVal.getTime())) ? sVal : (sVal ? new Date(sVal) : null);
    var eDate = (eVal instanceof Date && !isNaN(eVal.getTime())) ? eVal : (eVal ? new Date(eVal) : null);
    
    // Jika END < START atau dDay bernilai minus/salah di spreadsheet
    if (sDate && (!eDate || eDate < sDate || parseInt(row[3], 10) <= 0)) {
      var newEnd = new Date(sDate.getTime() + (durDays - 1) * 86400000);
      shJ.getRange(i + 2, 3).setValue(newEnd);   // Kolom C (END)
      shJ.getRange(i + 2, 4).setValue(durDays);  // Kolom D (Duration_Day = 5)
      shJ.getRange(i + 2, 5).setValue(dHour);    // Kolom E (Duration_Hour = 40)
      updated++;
    }
  }
  
  SpreadsheetApp.flush();
  var msg = "Berhasil merapikan " + updated + " baris jadwal di spreadsheet! Durasi sekarang 5 Hari (40 Jam).";
  Logger.log(msg);
  return msg;
}

/* ------------------------------ EXTERNAL TRAINING & AGENDA EVENT ------------------------------ */
function extractDateFromText(txt) {
  if (!txt) return "";
  var m = String(txt).match(/(\d{1,2})\s+(Januari|Februari|Maret|April|Mei|Juni|Juli|Agustus|September|Oktober|November|Desember|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})/i);
  if (!m) return "";
  var map = {
    januari: "Jan", februari: "Feb", maret: "Mar", april: "Apr", mei: "May", juni: "Jun",
    juli: "Jul", agustus: "Aug", september: "Sep", oktober: "Oct", november: "Nov", desember: "Dec",
    jan: "Jan", feb: "Feb", mar: "Mar", apr: "Apr", may: "May", jun: "Jun",
    jul: "Jul", aug: "Aug", sep: "Sep", oct: "Oct", nov: "Nov", dec: "Dec"
  };
  var day = ("0" + parseInt(m[1], 10)).slice(-2);
  var mon = map[m[2].toLowerCase()] || m[2].slice(0, 3);
  return day + "-" + mon + "-" + m[3];
}

function loadExternalData(ss, tz) {
  var shExt = ss.getSheetByName(SHEET_EXTERNAL_SCHEDULE);
  var shEv = ss.getSheetByName(SHEET_AGENDA_LUAR);
  var shMp = ss.getSheetByName(SHEET_EXTERNAL_MANPOWER);

  var mpById = {}, mpByAgenda = {}, allManpower = [];
  if (shMp && shMp.getLastRow() >= 2) {
    var mpLastCol = Math.max(15, shMp.getLastColumn());
    var mpRows = shMp.getRange(2, 1, shMp.getLastRow() - 1, mpLastCol).getValues();
    mpRows.forEach(function (r) {
      var colB = str(r[1]), colC = str(r[2]), nama = str(r[3]);
      if (!colB && !colC && !nama) return;
      // Di External_Training_Manpower, jika kolom C (Id_Karyawan) kosong dan kolom B berisi NIK/ID (mis. PGP260062), gunakan kolom B
      var idKar = colC || (!/^REG-/i.test(colB) ? colB : "");
      var idBook = colC ? colB : ("EXT-MP-" + str(r[0]));
      var idJad = str(r[8]), namaPel = str(r[9]);
      var pObj = buildPublicParticipantObj_(
        fmtDate(r[0], tz), idBook, idKar, nama, str(r[5]), str(r[6]) || str(r[5]),
        str(r[7]) || "-", idJad, namaPel, r[12], normValidasi(r[13])
      );
      allManpower.push(pObj);
      if (idJad) (mpById[idJad.toLowerCase()] = mpById[idJad.toLowerCase()] || []).push(pObj);
      if (namaPel) (mpByAgenda[namaPel.toLowerCase()] = mpByAgenda[namaPel.toLowerCase()] || []).push(pObj);
    });
  }

  var extList = [];
  if (shExt) {
    loadJadwal(shExt, tz).forEach(function (j, idx) {
      if (isClosed(j.status)) return;
      var dates = sanitizeJadwalDates(j.startRaw, j.endRaw, j.dHour, tz);
      var startStr = dates.start || extractDateFromText(j.agenda);
      var endStr = dates.end || startStr;
      var dur = startStr ? computeSmartDuration(j.dDay, j.dHour, j.startRaw, j.endRaw) : "Menunggu Jadwal";

      var keyId = (j.id || "").toLowerCase();
      var keyAg = (j.agenda || "").toLowerCase();
      var matched = (keyId && mpById[keyId]) ? mpById[keyId].slice() : [];
      if (!matched.length && keyAg) {
        Object.keys(mpByAgenda).forEach(function (k) {
          if (k === keyAg || k.indexOf(keyAg) !== -1 || keyAg.indexOf(k) !== -1) {
            matched = matched.concat(mpByAgenda[k]);
          }
        });
      }

      var kuota = j.kuota || (matched.length ? Math.max(15, matched.length) : 0);
      var byCountExt = kuota > 0 ? Math.max(0, kuota - matched.length) : 0;
      var sisaExtRaw = (j.sisaRaw !== "" && j.sisaRaw !== undefined && j.sisaRaw !== null && !isNaN(Number(j.sisaRaw)))
        ? Math.max(0, Number(j.sisaRaw))
        : byCountExt;
      var sisa = kuota > 0 ? Math.min(sisaExtRaw, byCountExt) : 0;

      extList.push({
        uid: "EXT-" + (idx + 1) + "-" + (j.id || "ITEM"),
        id_jadwal: j.id || ("EXT-PLAN-" + (idx + 1)),
        category: "external_training",
        category_label: "External Training",
        start: startStr,
        end: endStr,
        duration: dur,
        duration_day: parseInt(j.dDay, 10) || 0,
        duration_hour: j.bookingDuration || parseInt(j.dHour, 10) || 0,
        start_hour: j.startHour,
        start_minutes: j.startMinutes,
        agenda: j.agenda,
        pic: maskPhonesInText(j.pic),
        room: j.room,
        batch: j.batch || "External Training",
        kuota: kuota,
        sisa_kuota: sisa,
        total_terdaftar: matched.length,
        status: !startStr ? "Menunggu Jadwal" : (kuota > 0 && sisa <= 0 ? "Penuh" : (j.status || "Buka")),
        deskripsi: maskPhonesInText(j.deskripsi),
        peserta: matched
      });
    });
  }

  var eventList = [];
  if (shEv && shEv.getLastRow() >= 2) {
    var evLastCol = Math.max(8, shEv.getLastColumn());
    var evHeader = shEv.getRange(1, 1, 1, evLastCol).getValues()[0];
    function findEvCol(rx, defIdx) {
      for (var c = 0; c < evHeader.length; c++) {
        if (rx.test(str(evHeader[c]))) return c;
      }
      return defIdx;
    }
    var cEvHour = findEvCol(/^(start[\s_]?hour|jam[\s_]?mulai|waktu[\s_]?mulai)/i, 8);
    var cEvBatch = findEvCol(/^(batch|angkatan)/i, 9);
    var cEvKuota = findEvCol(/^(kuota|quota)/i, 10);
    var cEvSisa = findEvCol(/^(sisa[\s_]?kuota|sisa)/i, 11);
    var cEvDDay = findEvCol(/^(duration_day|durasi_hari)/i, 12);
    var cEvDHour = findEvCol(/^(duration_hour|durasi_jam)/i, 13);

    var evValues = shEv.getRange(2, 1, shEv.getLastRow() - 1, evLastCol).getValues();
    for (var eIdx = 0; eIdx < evValues.length; eIdx++) {
      var er = evValues[eIdx];
      var eId = str(er[0]), eAgenda = str(er[3]);
      if (!eId && !eAgenda) continue;
      var eStatus = str(er[6]);
      if (isClosed(eStatus)) continue;
      var eDDay = cEvDDay < er.length ? str(er[cEvDDay]) : "";
      var eDHour = cEvDHour < er.length ? str(er[cEvDHour]) : "";
      var eDates = sanitizeJadwalDates(er[1], er[2], parseInt(eDHour, 10) || 8, tz);
      var eStart = eDates.start || extractDateFromText(eAgenda);
      var eEnd = eDates.end || eStart;
      var eDur = eStart ? computeSmartDuration(eDDay, eDHour, er[1], er[2]) : "Menunggu Jadwal";
      var rawEvHour = cEvHour < er.length ? er[cEvHour] : "";
      var parsedEvH = parseGasStartHour(rawEvHour, tz);
      var evKuota = cEvKuota < er.length ? (Number(er[cEvKuota]) || 0) : 0;
      var evSisa = cEvSisa < er.length && er[cEvSisa] !== "" ? (Number(er[cEvSisa]) || 0) : evKuota;

      eventList.push({
        uid: "EVT-" + (eIdx + 1) + "-" + (eId || "AGENDA"),
        id_jadwal: eId || ("AGENDA-" + (eIdx + 1)),
        category: "agenda_event",
        category_label: "Agenda di Luar Training",
        start: eStart,
        end: eEnd,
        duration: eDur,
        duration_day: parseInt(eDDay, 10) || 0,
        duration_hour: parseInt(eDHour, 10) || 0,
        start_hour: parsedEvH.formatted,
        start_minutes: parsedEvH.minutes,
        agenda: eAgenda,
        pic: maskPhonesInText(er[4]),
        room: str(er[5]),
        batch: (cEvBatch < er.length && str(er[cEvBatch])) ? str(er[cEvBatch]) : "Event & Agenda",
        kuota: evKuota,
        sisa_kuota: evSisa,
        total_terdaftar: 0,
        status: !eStart ? "Menunggu Jadwal" : (eStatus || "Terjadwal"),
        deskripsi: maskPhonesInText(er[7]),
        peserta: []
      });
    }
  }

  return {
    external_schedules: extList,
    agenda_diluar_training: eventList,
    combined: extList.concat(eventList),
    total_manpower: allManpower.length
  };
}

function loadAtmpSheet(ss, tz, includeBudget) {
  var sh = ss.getSheetByName(SHEET_ATMP);
  var out = [];
  if (!sh) return out;
  var last = sh.getLastRow();
  if (last <= 1) return out;
  var lastCol = Math.max(15, sh.getLastColumn());
  var headerVals = sh.getRange(1, 1, 1, lastCol).getValues()[0];

  function findCol(regex, defIdx) {
    for (var c = 0; c < headerVals.length; c++) {
      if (regex.test(str(headerVals[c]))) return c;
    }
    return defIdx;
  }

  var cId = findCol(/^(id_jadwal|id)/i, 0);
  var cStart = findCol(/^start$/i, 1);
  var cEnd = findCol(/^end$/i, 2);
  var cYear = findCol(/^(year|tahun)$/i, 3);
  var cAgenda = findCol(/^(agenda|nama_pelatihan|pelatihan|program)/i, 4);
  var cPic = findCol(/^(pic|instruktur|trainer)/i, 5);
  var cLocation = findCol(/^(location|room|ruangan|lokasi)/i, 6);
  var cBatch = findCol(/^(batch|angkatan)/i, 7);
  var cPlan = findCol(/^(plan|kuota|quota|target)$/i, 8);
  var cActual = findCol(/^(actual|realisasi_peserta)(?![\s_]*budget)/i, 9);
  var cBudget = findCol(/^budget$/i, 10);
  var cActualBudget = findCol(/^(actual[\s_]?budget|realisasi[\s_]?budget|actual[\s_]?anggaran)/i, 11);
  var cStatus = findCol(/^status(?![\s_]*jadwal)/i, 12);
  var cDesc = findCol(/^(deskripsi|desc)/i, 13);
  var cStatusJadwal = findCol(/^(status[\s_]?jadwal|realisasi|keterangan[\s_]?jadwal)/i, 14);
  var cPlanStart = findCol(/^(plan[\s_]?start|tanggal[\s_]?rencana|jadwal[\s_]?awal|start[\s_]?awal)/i, -1);
  var cPlanEnd = findCol(/^(plan[\s_]?end|tanggal[\s_]?selesai[\s_]?rencana|end[\s_]?awal)/i, -1);

  var v = sh.getRange(2, 1, last - 1, lastCol).getValues();
  for (var i = 0; i < v.length; i++) {
    var r = v[i], id = str(r[cId]), agenda = str(r[cAgenda]);
    if (!id && !agenda) continue;
    var status = str(r[cStatus]);
    if (/batal|cancel/i.test(status)) continue;

    var startRaw = r[cStart];
    var endRaw = r[cEnd];
    var dates = sanitizeJadwalDates(startRaw, endRaw, "", tz);
    var yearNum = parseInt(r[cYear], 10);
    var dDay = 1;
    var sDate = (startRaw instanceof Date && !isNaN(startRaw.getTime())) ? startRaw : null;
    var eDate = (endRaw instanceof Date && !isNaN(endRaw.getTime())) ? endRaw : null;
    if (sDate && eDate && eDate.getTime() >= sDate.getTime()) {
      dDay = Math.max(1, Math.round((eDate.getTime() - sDate.getTime()) / 86400000) + 1);
    }
    var dHour = dDay * 8;
    var planVal = Number(r[cPlan]) || 0;
    var actualRaw = r[cActual];
    var actualVal = (actualRaw !== "" && actualRaw != null && !isNaN(Number(actualRaw))) ? Number(actualRaw) : 0;
    var sisa = Math.max(0, planVal - actualVal);

    var planStartRaw = cPlanStart !== -1 ? r[cPlanStart] : "";
    var planEndRaw = cPlanEnd !== -1 ? r[cPlanEnd] : "";
    var planDates = planStartRaw
      ? sanitizeJadwalDates(planStartRaw, planEndRaw || "", dHour, tz)
      : { start: "", end: (planEndRaw ? fmtDate(planEndRaw, tz) : "") };

    out.push({
      id_jadwal: id,
      start: dates.start,
      end: dates.end,
      year: (!isNaN(yearNum) && yearNum >= 2020 && yearNum <= 2035) ? yearNum : "",
      duration: dDay + " Hari (" + dHour + " Jam)",
      duration_day: dDay,
      duration_hour: dHour,
      start_hour: "",
      start_minutes: 9999,
      agenda: agenda,
      pic: maskPhonesInText(r[cPic]),
      room: str(r[cLocation]),
      location: str(r[cLocation]),
      batch: str(r[cBatch]),
      kuota: planVal,
      plan_participants: planVal,
      actual_participants: actualVal,
      total_terdaftar: actualVal,
      sisa_kuota: sisa,
      budget: includeBudget && cBudget !== -1 ? r[cBudget] : "",
      actual_budget: includeBudget && cActualBudget !== -1 ? r[cActualBudget] : "",
      status: status || "Buka",
      status_jadwal: cStatusJadwal !== -1 ? str(r[cStatusJadwal]) : "",
      plan_start: planDates.start || "",
      plan_end: planDates.end || "",
      deskripsi: maskPhonesInText(r[cDesc]),
      peserta: [],
      source_sheet: "ATMP"
    });
  }
  return out;
}

/* ------------------------------ GET ------------------------------ */
function buildMaskedParticipants(regs, tz) {
  return regs.map(function (r) {
    var idJ = str(r[8]), namaP = str(r[9]);
    if (!idJ && !namaP) return null;
    return buildPublicParticipantObj_(
      fmtDate(r[0], tz), str(r[1]), r[2], r[3], r[5], r[6], r[7],
      idJ, namaP, r[12], normValidasi(r[13])
    );
  }).filter(function (item) { return !!item; });
}

function doGet(e) {
  var action = (e && e.parameter && e.parameter.action) ? str(e.parameter.action).toLowerCase() : "";
  if (action === "competencies" || action === "competency") return handleCompetencyList();

  if (action === "atmp") {
    try {
      var cachedAtmp = cacheGetJson("PUB_ATMP_PUBLIC_V2");
      if (cachedAtmp) return jsonOut(cachedAtmp);
      var ssAtmp = getSpreadsheet();
      var tzAtmp = ssAtmp.getSpreadsheetTimeZone() || "Asia/Jakarta";
      var atmpPayload = {
        status: "success",
        source: SHEET_ATMP,
        data: loadAtmpSheet(ssAtmp, tzAtmp, false),
        generated_at: new Date().toISOString()
      };
      cachePutJson("PUB_ATMP_PUBLIC_V2", atmpPayload, READ_CACHE_TTL_SEC);
      return jsonOut(atmpPayload);
    } catch (errAtmp) {
      return fail("E_SERVER", "Gagal membaca sheet " + SHEET_ATMP + ": " + errAtmp);
    }
  }

  if (action === "external_calendar" || action === "external") {
    try {
      var cachedExt = cacheGetJson("PUB_EXTERNAL_V2");
      if (cachedExt) return jsonOut(cachedExt);
      var ssExt = getSpreadsheet();
      var tzExt = ssExt.getSpreadsheetTimeZone() || "Asia/Jakarta";
      var extRes = loadExternalData(ssExt, tzExt);
      var extPayload = { status: "success", external: extRes, generated_at: new Date().toISOString() };
      cachePutJson("PUB_EXTERNAL_V2", extPayload, READ_CACHE_TTL_SEC);
      return jsonOut(extPayload);
    } catch (errExt) {
      return fail("E_SERVER", "Gagal membaca kalender eksternal: " + errExt);
    }
  }

  if (action === "rooms") {
    try {
      var cachedRooms = cacheGetJson("PUB_ROOMS_V2");
      if (cachedRooms) return jsonOut(cachedRooms);
      var ssRooms = getSpreadsheet();
      var tzRooms = ssRooms.getSpreadsheetTimeZone() || "Asia/Jakarta";
      var roomsPayload = {
        status: "success",
        source_list: SHEET_ROOM_LIST,
        source_use: SHEET_ROOMS_USE,
        data: loadRoomData(ssRooms, tzRooms),
        generated_at: new Date().toISOString()
      };
      cachePutJson("PUB_ROOMS_V2", roomsPayload, READ_CACHE_TTL_SEC);
      return jsonOut(roomsPayload);
    } catch (errRooms) {
      return fail("E_SERVER", "Gagal membaca data ruangan: " + errRooms);
    }
  }

  if (action === "participants") {
    try {
      var cachedPart = cacheGetJson("PUB_PARTICIPANTS_V2");
      if (cachedPart) return jsonOut(cachedPart);
      var ssPart = getSpreadsheet();
      var tzPart = ssPart.getSpreadsheetTimeZone() || "Asia/Jakarta";
      var shPart = ssPart.getSheetByName(SHEET_PENDAFTARAN);
      var regsPart = shPart ? readPendaftaran(shPart) : [];
      var maskedPart = buildMaskedParticipants(regsPart, tzPart);
      var partPayload = { status: "success", total: maskedPart.length, data: maskedPart, generated_at: new Date().toISOString() };
      cachePutJson("PUB_PARTICIPANTS_V2", partPayload, READ_CACHE_TTL_SEC);
      return jsonOut(partPayload);
    } catch (errPart) {
      return fail("E_SERVER", "Gagal membaca data peserta: " + errPart);
    }
  }

  if (action === "run_autolock" || action === "setup_autolock_trigger") {
    return fail("E_AUTH", "Endpoint ini memerlukan autentikasi admin via POST.");
  }

  try {
    var cachedSched = cacheGetJson("PUB_SCHEDULE_V2");
    if (cachedSched) return jsonOut(cachedSched);

    var ss = getSpreadsheet(), shJ = ss.getSheetByName(SHEET_JADWAL);
    if (!shJ) return fail("E_SHEET_JADWAL", "Sheet '" + SHEET_JADWAL + "' tidak ditemukan.");
    var tz = ss.getSpreadsheetTimeZone() || "Asia/Jakarta";
    var shP = ss.getSheetByName(SHEET_PENDAFTARAN);
    var regs = shP ? readPendaftaran(shP) : [];
    var counts = countByJadwal(regs), byJadwalId = {}, byAgendaFallback = {};

    regs.forEach(function (r) {
      var idJ = str(r[8]), namaP = str(r[9]);
      if (!idJ && !namaP) return;
      // Data pribadi (No HP, ID penuh, nama lengkap) disamarkan kuat demi privasi.
      var pObj = buildPublicParticipantObj_(
        fmtDate(r[0], tz), str(r[1]), r[2], r[3], r[5], r[6], r[7],
        idJ, namaP, r[12], normValidasi(r[13])
      );
      // Strict mapping: Hanya index ke id_jadwal jika tersedia.
      // Dilarang keras memasukkan peserta yang memiliki id_jadwal ke dalam bucket agenda umum,
      // agar tidak bocor ke batch/jadwal lain atau training request yang judulnya sama.
      if (idJ) {
        (byJadwalId[idJ] = byJadwalId[idJ] || []).push(pObj);
      } else if (namaP) {
        (byAgendaFallback[namaP] = byAgendaFallback[namaP] || []).push(pObj);
      }
    });

    var list = [];
    loadJadwal(shJ, tz).forEach(function (j) {
      if (/batal|cancel/i.test(j.status)) return;
      var sisa = computeSisa(j, counts);
      var dur = computeSmartDuration(j.dDay, j.dHour, j.startRaw, j.endRaw);
      var dates = sanitizeJadwalDates(j.startRaw, j.endRaw, j.dHour, tz);
      var isH1Closed = isRegistrationClosedH1(j.startRaw, tz);
      var isManualClosed = isClosed(j.status);
      var isRegClosed = isManualClosed || isH1Closed;

      // Strict matching: Hanya ambil peserta yang benar-benar terdaftar di id_jadwal ini.
      // Fallback ke agenda HANYA jika id_jadwal kosong dan ada peserta tanpa ID jadwal.
      var peserta = (j.id && byJadwalId[j.id]) ? byJadwalId[j.id] : [];
      if (peserta.length === 0 && (!j.id || !byJadwalId[j.id]) && j.agenda && byAgendaFallback[j.agenda]) {
        peserta = byAgendaFallback[j.agenda];
      }
      var totalPesertaCount = peserta.length;

      var st = "Buka";
      if (isManualClosed) {
        st = j.status;
      } else if (isH1Closed) {
        st = "Pendaftaran Ditutup (H-1)";
      } else if (sisa <= 0) {
        st = "Penuh";
      } else if (j.status && !/penuh/i.test(j.status)) {
        st = j.status;
      }

      var planDates = j.planStartRaw
        ? sanitizeJadwalDates(j.planStartRaw, j.planEndRaw || "", j.dHour, tz)
        : { start: "", end: (j.planEndRaw ? fmtDate(j.planEndRaw, tz) : "") };

      list.push({
        id_jadwal: j.id, start: dates.start, end: dates.end, duration: dur,
        duration_day: parseInt(j.dDay, 10) || 0,
        duration_hour: parseInt(j.dHour, 10) || 0,
        start_hour: j.startHour, start_minutes: j.startMinutes,
        agenda: j.agenda, pic: maskPhonesInText(j.pic), room: j.room, batch: j.batch, kuota: j.kuota, sisa_kuota: sisa,
        total_terdaftar: totalPesertaCount,
        is_closed_h1: isH1Closed,
        is_registration_closed: isRegClosed,
        status: st,
        status_jadwal: j.statusJadwal || "",
        plan_start: planDates.start || "",
        plan_end: planDates.end || "",
        deskripsi: maskPhonesInText(j.deskripsi), peserta: peserta,
        is_room_booking: j.isRoomBooking,
        usage_type: j.usageType,
        linked_schedule_id: j.linkedScheduleId
      });
    });

    // Kumpulkan seluruh Training Request (Custom Request di luar jadwal) dari Data Pendaftaran
    var reqGroups = {};
    regs.forEach(function (r) {
      var idJ = str(r[8]), namaP = str(r[9]);
      var isReq = (/^REQ-/i.test(idJ)) || (/^CUSTOM/i.test(idJ)) || (/custom request/i.test(namaP));
      if (!isReq) return;
      if (isRejected(str(r[13]))) return; // request yang sudah ditolak admin tidak ditampilkan

      var groupKey = idJ || str(r[1]) || namaP;
      if (!reqGroups[groupKey]) {
        var startRaw = r[10] || r[0];
        var endRaw = r[11] || r[10] || r[0];
        var isTentative = !r[10] || str(r[10]) === "" || str(r[10]) === "-";
        var parsedDates = sanitizeJadwalDates(startRaw, endRaw, 8, tz);
        var tStart = isTentative ? (isoDate(r[0], tz) || isoDate(new Date(), tz)) : parsedDates.start;
        var tEnd = isTentative ? tStart : parsedDates.end;

        var rawDoc = str(r[14]);
        reqGroups[groupKey] = {
          id_jadwal: idJ || ("REQ-" + str(r[1])),
          id_booking: maskIdStrong(r[1]),
          agenda: namaP || "Training Request",
          start: tStart,
          end: tEnd,
          is_tentative: isTentative,
          pic: maskPicDisplay(str(r[12]) || "PIC Pemohon"),
          has_dokumen: !!(rawDoc && rawDoc !== "-"),
          peserta: []
        };
      }

      var pObj = buildPublicParticipantObj_(
        fmtDate(r[0], tz), str(r[1]), r[2], r[3], r[5], r[6], r[7],
        idJ, namaP, r[12], normValidasi(r[13])
      );
      reqGroups[groupKey].peserta.push(pObj);
    });

    var normStr = function(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]/g, ""); };

    Object.keys(reqGroups).forEach(function (k) {
      var req = reqGroups[k];
      var cleanReqTitle = normStr(req.agenda);
      var matched = null;

      // Cari apakah sudah ada jadwal resmi yang cocok di Jadwal Pelatihan.
      // Kecocokan JUDUL saja tidak cukup (judul yang sama dipakai banyak batch/tanggal), maka:
      //  - Request BERTANGGAL  : cocok hanya jika tanggal usulan berada dalam rentang jadwal resmi.
      //  - Request TENTATIF    : cocok hanya jika hanya ada SATU jadwal resmi dengan judul tersebut.
      var dayNum = function (str) {
        var t = String(str || "");
        var iso = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (iso) return (+iso[1]) * 10000 + (+iso[2]) * 100 + (+iso[3]);
        var d = new Date(Date.parse(t));
        return isNaN(d.getTime()) ? 0 : d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
      };
      var titleCands = [];
      for (var m = 0; m < list.length; m++) {
        var itemOfficial = list[m];
        if (itemOfficial.is_request) continue;
        if (itemOfficial.id_jadwal && req.id_jadwal && itemOfficial.id_jadwal.toLowerCase() === req.id_jadwal.toLowerCase()) {
          matched = itemOfficial;
          break;
        }
        var cleanOfficialTitle = normStr(itemOfficial.agenda);
        if (cleanReqTitle && cleanOfficialTitle && (cleanOfficialTitle === cleanReqTitle || cleanOfficialTitle.indexOf(cleanReqTitle) !== -1 || cleanReqTitle.indexOf(cleanOfficialTitle) !== -1)) {
          titleCands.push(itemOfficial);
        }
      }
      if (!matched) {
        if (!req.is_tentative) {
          var reqDay = dayNum(req.start);
          for (var c2 = 0; c2 < titleCands.length; c2++) {
            var s0 = dayNum(titleCands[c2].start), e0 = dayNum(titleCands[c2].end) || s0;
            if (reqDay && s0 && reqDay >= s0 && reqDay <= e0) { matched = titleCands[c2]; break; }
          }
        } else if (titleCands.length === 1) {
          matched = titleCands[0];
        }
      }
      var isSynced = !!matched;
      var syncedId = matched ? matched.id_jadwal : "";
      var statusLnD = isSynced ? ("Tersinkron dengan Jadwal Resmi (" + syncedId + ")") : "Belum didaftarkan Admin LnD jadwalnya";

      if (matched) {
        matched.has_linked_request = true;
        matched.linked_request_id = req.id_jadwal;
        matched.linked_request_count = (matched.linked_request_count || 0) + req.peserta.length;
      }

      list.push({
        id_jadwal: req.id_jadwal,
        id_booking: req.id_booking,
        start: req.start,
        end: req.end,
        duration: req.is_tentative ? "Tentatif (Menunggu Admin LnD)" : "2 Hari (16 Jam)",
        start_hour: "08:00",
        start_minutes: 480,
        agenda: req.agenda,
        pic: req.pic,
        room: "Tentatif (Gold Room / Diklat)",
        batch: "Training Request",
        kuota: req.peserta.length,
        sisa_kuota: 0,
        total_terdaftar: req.peserta.length,
        status: statusLnD,
        status_lnd: statusLnD,
        is_request: true,
        is_synced: isSynced,
        synced_schedule_id: syncedId,
        is_tentative: req.is_tentative,
        has_dokumen: req.has_dokumen,
        deskripsi: "Pengajuan Training Request di luar jadwal oleh " + req.pic + " (" + req.peserta.length + " peserta). Status: " + statusLnD + ".",
        peserta: req.peserta
      });
    });

    // Urutkan jadwal secara kronologis: Tanggal Mulai ASC, lalu Jam Mulai (Start Hour) ASC
    list.sort(function (a, b) {
      var parseTime = function (dStr) {
        if (!dStr) return 0;
        var p = Date.parse(dStr);
        return isNaN(p) ? 0 : p;
      };
      var diff = parseTime(a.start) - parseTime(b.start);
      if (diff !== 0) return diff;
      var minA = a.start_minutes != null ? a.start_minutes : 9999;
      var minB = b.start_minutes != null ? b.start_minutes : 9999;
      if (minA !== minB) return minA - minB;
      return String(a.agenda).localeCompare(String(b.agenda));
    });

    var externalData = null;
    try { externalData = loadExternalData(ss, tz); } catch (eExtIgn) {}

    var roomsData = null;
    try { roomsData = loadRoomData(ss, tz); } catch (eRmIgn) {}

    var payloadOut = { status: "success", total: list.length, data: list, external: externalData, rooms: roomsData, generated_at: new Date().toISOString() };
    cachePutJson("PUB_SCHEDULE_V2", payloadOut, READ_CACHE_TTL_SEC);
    return jsonOut(payloadOut);
  } catch (err) {
    return fail("E_SERVER", "Terjadi kesalahan saat membaca jadwal: " + err);
  }
}

/* ------------------------------ POST ------------------------------ */
function parsePayload(e) {
  if (e && e.postData && e.postData.contents) {
    try { return { data: JSON.parse(e.postData.contents) }; }
    catch (x) { return { code: "E_JSON_INVALID", error: "Format JSON tidak valid." }; }
  }
  if (e && e.parameter && e.parameter.payload) {
    try { return { data: JSON.parse(e.parameter.payload) }; }
    catch (x2) { return { code: "E_JSON_INVALID", error: "Format JSON tidak valid." }; }
  }
  return { code: "E_PAYLOAD_KOSONG", error: "Tidak ada data yang dikirim." };
}

function withScriptLock_(fn) {
  var lock = LockService.getScriptLock();
  try { lock.waitLock(20000); }
  catch (err) { return fail("E_BUSY", "Server sedang sibuk memproses permintaan lain. Coba lagi beberapa saat."); }
  try { return fn(); }
  finally { try { lock.releaseLock(); } catch (x) {} }
}

function doPost(e) {
  try {
    var pp = parsePayload(e);
    if (pp.error) return fail(pp.code, pp.error);
    var d = pp.data || {};
    var action = str(d.action);

    // Login & endpoint admin read-only tidak perlu menunggu lock penulisan.
    if (action === "admin_login") return handleAdminLogin(d);
    if (action === "admin_verify_password") return handleAdminVerifyPassword(d);
    if (action === "admin_get_atmp" || action === "admin_list_request_documents" ||
        action === "admin_get_document" || action === "admin_revoke_sessions") {
      return dispatchAdminAction_(action, d);
    }

    // Mutasi admin: validasi token + role dulu di dispatchAdminAction_ (atau pakai lock untuk tulis).
    if (adminActionRoles_(action)) {
      return withScriptLock_(function () {
        return dispatchAdminAction_(action, d);
      });
    }

    if (action === "submit_competency") {
      return withScriptLock_(function () { return handleCompetencySubmit(d); });
    }
    if (action === "submit_competency_batch") {
      return withScriptLock_(function () { return handleCompetencyBatch(d); });
    }

    return handlePublicRegistration_(d);
  } catch (err) {
    Logger.log("doPost error: " + err + (err && err.stack ? "\n" + err.stack : ""));
    return fail("E_SERVER", "Terjadi kesalahan pada server saat memproses permintaan.");
  }
}

function handlePublicRegistration_(payload) {
  var list = payload.peserta;
  if (rateLimitHit_("REG_GLOBAL", 60) > 60) return fail("E_RATE_LIMIT", "Terlalu banyak pengiriman pendaftaran. Coba lagi dalam satu menit.");
  if (!Array.isArray(list) || !list.length) return fail("E_PESERTA_KOSONG", "Daftar peserta tidak boleh kosong.");
  if (list.length > MAX_PESERTA) return fail("E_PESERTA_TERLALU_BANYAK", "Maksimal " + MAX_PESERTA + " peserta per pengiriman.");
  var idJadwal = str(payload.id_jadwal);
  var picName = cleanText_(payload.pic_pendaftaran || payload.pic_name, 150);
  var picPhone = cleanText_(payload.no_hp_pic || payload.pic_phone || payload.kontak_pic || payload.picPhone, 30);
  if (!idJadwal) return fail("E_JADWAL_KOSONG", "Jadwal pelatihan wajib dipilih.");
  if (idJadwal.length > 80 || /[\u0000-\u001F]/.test(idJadwal)) return fail("E_VALIDASI", "ID jadwal tidak valid.");
  if (!picName) return fail("E_PIC_KOSONG", "Nama PIC pendaftaran wajib diisi.");
  if (rateLimitHit_("REG_PIC_" + (picName.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 40) || "-"), 600) > 20) {
    return fail("E_RATE_LIMIT", "Terlalu banyak pengiriman dari PIC yang sama. Coba lagi dalam beberapa menit.");
  }

  // Format PIC pendaftaran lengkap dengan nomor kontak jika tersedia: e.g. "Nama PIC (No HP)"
  var pic = picName;
  if (picPhone && pic.indexOf(picPhone) === -1) {
    pic = pic + " (" + picPhone + ")";
  }

  var idBooking = str(payload.id_booking);
  if (!/^[A-Za-z0-9_\-]{1,40}$/.test(idBooking)) idBooking = "";

  var isCustom = (payload.is_custom === true) || (/^REQ-/i.test(idJadwal)) || (/^CUSTOM/i.test(idJadwal));
  var customName = cleanText_(payload.nama_pelatihan, 150) || "Permintaan Pelatihan Khusus";
  var customStart = str(payload.tanggal_mulai);
  var customEnd = str(payload.tanggal_selesai) || customStart;
  if (isCustom && ((customStart && !isSafeDateText_(customStart)) || (customEnd && !isSafeDateText_(customEnd)))) {
    return fail("E_VALIDASI", "Format tanggal tidak valid.");
  }

  // Validasi format peserta & lampiran sebelum mengambil lock.
  var company = cleanText_(payload.perusahaan, 100) || DEFAULT_COMPANY, clean = [], seen = {}, preErrors = [];
  for (var i = 0; i < list.length; i++) {
    var p = list[i] || {}, n = i + 1;
    var nama = cleanText_(p.nama_karyawan || p.nama, 100).replace(/\s+/g, " ");
    var nik = str(p.id_karyawan || p.nip).replace(/\s+/g, "");
    var hp = str(p.no_hp || p.telepon).replace(/[\s\-().]/g, "");
    if (!nik) preErrors.push("Baris " + n + ": ID karyawan wajib diisi.");
    else if (!/^[A-Za-z0-9._\-\/]{3,32}$/.test(nik)) preErrors.push("Baris " + n + ": format ID karyawan tidak valid.");
    if (!nama) preErrors.push("Baris " + n + ": nama wajib diisi.");
    if (!/^(\+?62|0)8\d{7,12}$/.test(hp)) preErrors.push("Baris " + n + ": nomor HP tidak valid.");
    var key = nik.toLowerCase();
    if (nik && seen[key]) preErrors.push("Baris " + n + ": ID " + nik + " terdaftar dua kali.");
    seen[key] = true;
    clean.push({ nik: nik, nama: nama, hp: hp, jabatan: cleanText_(p.jabatan, 100), dept: cleanText_(p.departement || p.dept, 100), perusahaan: cleanText_(p.perusahaan, 100) || company });
  }
  if (preErrors.length) return fail("E_VALIDASI", preErrors.slice(0, 5).join(" "), { errors: preErrors });

  // Validasi lampiran: harus PDF/JPG asli (cek magic bytes) dan maksimal 5 MB.
  var fileKind = null;
  if (payload.file_data) {
    var fileBytes;
    try { fileBytes = Utilities.base64Decode(String(payload.file_data)); }
    catch (eFd) { return fail("E_VALIDASI", "Isi berkas lampiran rusak."); }
    if (fileBytes.length > REG_MAX_FILE_BYTES) return fail("E_VALIDASI", "Ukuran lampiran melebihi 5 MB.");
    fileKind = sniffCompetencyFile(fileBytes);
    if (!fileKind.ok) return fail("E_VALIDASI", "Lampiran harus berformat PDF atau JPG yang valid.");
  }

  return withScriptLock_(function () {
    var ss = getSpreadsheet(), tz = ss.getSpreadsheetTimeZone() || "Asia/Jakarta";
    var shJ = ss.getSheetByName(SHEET_JADWAL), shP = ss.getSheetByName(SHEET_PENDAFTARAN);
    if (!shJ) return fail("E_SHEET_JADWAL", "Sheet '" + SHEET_JADWAL + "' tidak ditemukan.");
    if (!shP) return fail("E_SHEET_DAFTAR", "Sheet '" + SHEET_PENDAFTARAN + "' tidak ditemukan.");

    ensureHeader(shP);
    var regs = readPendaftaran(shP);
    var all = loadJadwal(shJ, tz);

    var j = null;
    if (isCustom) {
      var matchesOfficial = all.some(function (x) {
        return x.id && x.id.toLowerCase() === idJadwal.toLowerCase();
      });
      if (matchesOfficial) {
        return fail("E_VALIDASI", "ID jadwal resmi tidak valid untuk permintaan khusus.");
      }
      var reqIdSafe = cleanText_(idJadwal, 80);
      if (!/^(REQ-|CUSTOM)/i.test(reqIdSafe)) {
        reqIdSafe = "REQ-" + (idBooking || Utilities.formatDate(new Date(), tz, "yyyyMMdd-HHmmss"));
      }
      j = {
        id: reqIdSafe,
        agenda: customName,
        startRaw: customStart,
        endRaw: customEnd,
        room: cleanText_(payload.ruangan, 80) || "Gold Room",
        batch: "Custom Request",
        kuota: 99,
        sisa_kuota: 99,
        status: "Buka",
        isCustom: true
      };
    } else {
      for (var a = 0; a < all.length; a++) if (all[a].id === idJadwal) { j = all[a]; break; }
      if (!j) return fail("E_JADWAL_TIDAK_ADA", "Jadwal '" + idJadwal + "' tidak ditemukan. Muat ulang halaman.");
      if (isClosed(j.status)) return fail("E_JADWAL_DITUTUP", "Pendaftaran untuk jadwal ini sudah resmi ditutup dan tidak dapat menerima pendaftaran lagi.");
      if (isRegistrationClosedH1(j.startRaw, tz)) {
        return fail("E_JADWAL_H1_DITUTUP", "Pendaftaran untuk jadwal pelatihan ini sudah resmi ditutup karena telah mencapai batas cut-off (H-1 pukul 12:00 siang sebelum pelaksanaan).");
      }
    }

    // Idempoten: kiriman ulang dengan ID booking sama PADA JADWAL YANG SAMA tidak menggandakan data
    if (idBooking && j && j.id) {
      var sudah = regs.filter(function (r) { return str(r[1]) === idBooking && str(r[8]) === j.id; }).length;
      if (sudah) return jsonOut({ status: "success", duplicate: true, message: "Pendaftaran untuk jadwal ini sudah tersimpan sebelumnya.", id_booking: idBooking, total_peserta: sudah });
    }

    var counts = countByJadwal(regs), sisa = isCustom ? 99 : computeSisa(j, counts);
    if (!isCustom) {
      if (sisa <= 0) {
        return fail("E_KUOTA_PENUH", "Maaf, kuota untuk jadwal '" + j.agenda + "' sudah penuh. Gunakan menu Permintaan Pelatihan Khusus (Waiting List) bila ingin mengajukan.");
      }
      if (clean.length > sisa) {
        return fail("E_KUOTA_KURANG", "Sisa kuota hanya " + sisa + " kursi, sedangkan Anda mengirim " + clean.length + " peserta.", { sisa_kuota: sisa });
      }
    }

    // Tolak peserta yang sudah terdaftar pada jadwal yang sama
    var dupErrors = [], existing = {};
    regs.forEach(function (r) { if (j.id && str(r[8]) === j.id && !isRejected(str(r[13]))) existing[str(r[2]).toLowerCase()] = true; });
    for (var di = 0; di < clean.length; di++) {
      if (existing[clean[di].nik.toLowerCase()]) {
        dupErrors.push("Baris " + (di + 1) + ": ID " + clean[di].nik + " sudah terdaftar di pelatihan ini.");
      }
    }
    if (dupErrors.length) return fail("E_VALIDASI", dupErrors.slice(0, 5).join(" "), { errors: dupErrors });

    // ID booking unik
    var used = {};
    regs.forEach(function (r) { used[str(r[1])] = true; });
    if (!idBooking || used[idBooking]) {
      do { idBooking = "REG-" + Utilities.formatDate(new Date(), tz, "yyyy") + "-" + Math.floor(1000 + Math.random() * 9000); } while (used[idBooking]);
    }

    // Unggah dokumen lampiran ke Google Drive jika dilampirkan
    var fileUrl = "";
    if (payload.file_data && payload.file_name) {
      try {
        fileUrl = saveFileToDrive(payload.file_data, str(payload.file_name), fileKind ? fileKind.mime : "application/pdf", idBooking);
      } catch (eDoc) {
        Logger.log("Gagal unggah file ke Drive: " + eDoc);
      }
    }

    var ts = Utilities.formatDate(new Date(), tz, "yyyy-MM-dd HH:mm:ss");
    var tglMulai = isCustom ? str(payload.tanggal_mulai) : isoDate(j.startRaw, tz);
    var tglSelesai = isCustom ? (str(payload.tanggal_selesai) || tglMulai) : isoDate(j.endRaw, tz);
    var statusValidasi = "OK"; // selalu ditetapkan server, bukan dari input klien
    var rows = clean.map(function (c) {
      return [ts, idBooking, c.nik, c.nama, c.hp, c.jabatan, c.dept, c.perusahaan, j.id, j.agenda, tglMulai, tglSelesai, pic, statusValidasi, fileUrl || "-"];
    });

    var range = shP.getRange(shP.getLastRow() + 1, 1, rows.length, HEADERS.length);
    range.setNumberFormat("@");          // teks: NIK 16 digit & nol di depan HP tidak rusak
    range.setValues(rows);
    SpreadsheetApp.flush();

    var newSisa = Math.max(0, sisa - rows.length);
    if (!isCustom && j.row) {
      try {
        var hdrRow = shJ.getRange(1, 1, 1, Math.max(14, shJ.getLastColumn())).getValues()[0];
        var colSisaIdx = -1, colStatusIdx = -1;
        for (var hc = 0; hc < hdrRow.length; hc++) {
          var hName = str(hdrRow[hc]);
          if (colSisaIdx === -1 && /^(sisa[\s_]?kuota|sisa)/i.test(hName)) colSisaIdx = hc;
          if (colStatusIdx === -1 && /^status(?![\s_]*jadwal)/i.test(hName)) colStatusIdx = hc;
        }
        if (colSisaIdx === -1) colSisaIdx = 11;   // Kolom L (1-based: 12) = Sisa Kuota
        if (colStatusIdx === -1) colStatusIdx = 12; // Kolom M (1-based: 13) = STATUS
        var cSisaCell = shJ.getRange(j.row, colSisaIdx + 1);
        if (!cSisaCell.getFormula()) cSisaCell.setValue(newSisa);
        if (newSisa <= 0) {
          var cStatusCell = shJ.getRange(j.row, colStatusIdx + 1);
          if (!cStatusCell.getFormula()) cStatusCell.setValue("Penuh");
        }
      } catch (eK) { Logger.log("Update sisa kuota gagal: " + eK); }
    }

    invalidatePublicReadCaches();

    return jsonOut({
      status: "success",
      message: isCustom
        ? "Permintaan pelatihan di luar jadwal berhasil diajukan untuk " + rows.length + " peserta. Tim L&D akan segera memvalidasi pengajuan Anda."
        : "Pendaftaran berhasil disimpan untuk " + rows.length + " peserta.",
      id_booking: idBooking,
      total_peserta: rows.length,
      sisa_kuota: isCustom ? null : newSisa,
      timestamp: ts,
      has_document: !!fileUrl,
      is_custom: isCustom
    });
  });
}



/* =========================================================================
 * PENCATATAN KOMPETENSI KARYAWAN (SELF-SERVICE, INDIVIDUAL & KOLEKTIF)
 * ========================================================================= */
var SHEET_MASTER_COMPETENCY = "Master_Competency";
var SHEET_SUBMIT_COMPETENCY = "Submit_Manpower_Competency";
var COMPETENCY_MAX_FILE_BYTES = 2 * 1024 * 1024;   // 2 MB per lampiran
var COMPETENCY_MAX_ITEMS = 5;                      // maks kompetensi (lampiran) per permintaan
var COMPETENCY_CACHE_KEY = "competency_master_v1";
var COMPETENCY_HEADERS = ["Timestamp", "ID_Submit", "NIK_NoHP", "Nama", "Departemen", "Jabatan",
  "Position_Title", "Nama_Kompetensi", "Tanggal_Pelatihan", "Bulan_Pelatihan", "Tahun_Pelatihan",
  "Nama_File", "Link_Dokumen"];
var BULAN_ID = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus",
  "September", "Oktober", "November", "Desember"];

/** Daftar kompetensi unik dari Master_Competency kolom C (NAMA KOMPETENSI) + kolom D (JENIS). */
function getCompetencyMaster(forceFresh) {
  var cache = CacheService.getScriptCache();
  if (!forceFresh) {
    try {
      var hit = cache.get(COMPETENCY_CACHE_KEY);
      if (hit) return JSON.parse(hit);
    } catch (eC) {}
  }
  var sh = getSpreadsheet().getSheetByName(SHEET_MASTER_COMPETENCY);
  if (!sh) throw new Error("Sheet '" + SHEET_MASTER_COMPETENCY + "' tidak ditemukan.");
  var last = sh.getLastRow(), out = [], seen = {};
  if (last >= 2) {
    sh.getRange(2, 3, last - 1, 2).getValues().forEach(function (r) {
      var nama = str(r[0]).replace(/\s+/g, " ");
      if (!nama || seen[nama.toLowerCase()]) return;
      seen[nama.toLowerCase()] = true;
      out.push({ nama: nama, jenis: str(r[1]) });
    });
  }
  try { cache.put(COMPETENCY_CACHE_KEY, JSON.stringify(out), 300); } catch (eP) {}
  return out;
}

function masterIndex(list) {
  var o = {};
  (list || []).forEach(function (c) { o[c.nama.toLowerCase()] = c.nama; });
  return o;
}

function handleCompetencyList() {
  try {
    var list = getCompetencyMaster(false);
    return jsonOut({ status: "success", total: list.length, competencies: list });
  } catch (err) {
    return fail("E_KOMPETENSI_MASTER", "Gagal membaca daftar kompetensi: " + err);
  }
}

function ensureCompetencySheet(ss) {
  var sh = ss.getSheetByName(SHEET_SUBMIT_COMPETENCY);
  if (!sh) sh = ss.insertSheet(SHEET_SUBMIT_COMPETENCY);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, COMPETENCY_HEADERS.length).setValues([COMPETENCY_HEADERS]).setFontWeight("bold");
    sh.setFrozenRows(1);
  }
  return sh;
}

/** NIK KTP (16 digit) atau nomor HP Indonesia (08xx / 628xx / +628xx). */
function isValidNikOrHp(v) {
  return /^\d{16}$/.test(v) || /^(\+?62|0)8\d{7,12}$/.test(v);
}

/** Buang karakter terlarang untuk nama file Drive. */
function safeFilePart(s) {
  return String(s == null ? "" : s).replace(/[\\\/:*?"<>|#%]+/g, "-").replace(/\s+/g, " ").trim();
}

/** Mengembalikan {ok, ext, mime} bila isi file benar-benar JPG / PDF (cek magic bytes). */
function sniffCompetencyFile(bytes) {
  if (bytes.length >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46)
    return { ok: true, ext: "pdf", mime: "application/pdf" };
  if (bytes.length >= 3 && (bytes[0] & 0xFF) === 0xFF && (bytes[1] & 0xFF) === 0xD8 && (bytes[2] & 0xFF) === 0xFF)
    return { ok: true, ext: "jpg", mime: "image/jpeg" };
  return { ok: false };
}

function parseYmdStrict(s) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str(s));
  if (!m) return null;
  var y = +m[1], mo = +m[2], d = +m[3], dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return { y: y, mo: mo, d: d, iso: m[0] };
}

/**
 * Menyimpan 1 karyawan x N kompetensi. Setiap kompetensi = 1 baris data + 1 file lampiran.
 * Idempoten berdasarkan id_submit (kiriman ulang karena jaringan putus tidak menggandakan data).
 * Dipanggil dari doPost (sudah memegang LockService).
 */
function handleCompetencySubmit(p) {
  var idSubmit = str(p.id_submit);
  if (!idSubmit) return fail("E_VALIDASI", "ID pengiriman kosong. Muat ulang halaman.");
  if (idSubmit.length > 60) return fail("E_VALIDASI", "ID pengiriman tidak valid.");
  if (rateLimitHit_("CMP_GLOBAL", 60) > 40) return fail("E_RATE_LIMIT", "Terlalu banyak pengiriman. Coba lagi dalam satu menit.");

  var nik = str(p.nik_nohp).replace(/[\s\-().]/g, "");
  var nama = cleanText_(p.nama, 100).replace(/\s+/g, " ");
  var dept = cleanText_(p.departemen, 100).replace(/\s+/g, " ");
  var jabatan = cleanText_(p.jabatan, 100).replace(/\s+/g, " ");
  var title = cleanText_(p.position_title, 100).replace(/\s+/g, " ");
  var items = p.items;

  var errors = [];
  if (!isValidNikOrHp(nik)) errors.push("NIK KTP harus 16 digit atau Nomor HP tidak valid.");
  if (!nama) errors.push("Nama wajib diisi.");
  if (!dept) errors.push("Departemen wajib diisi.");
  if (!jabatan) errors.push("Jabatan wajib diisi.");
  if (!title) errors.push("Position Title wajib diisi.");
  if (!Array.isArray(items) || !items.length) errors.push("Pilih minimal 1 kompetensi.");
  else if (items.length > COMPETENCY_MAX_ITEMS) errors.push("Maksimal " + COMPETENCY_MAX_ITEMS + " kompetensi per pengiriman.");
  if (errors.length) return fail("E_VALIDASI", errors.join(" "), { errors: errors });

  var ss = getSpreadsheet(), tz = ss.getSpreadsheetTimeZone() || "Asia/Jakarta";
  var sh = ensureCompetencySheet(ss);

  // Idempoten: ID yang sama sudah tersimpan.
  var lastRow = sh.getLastRow();
  if (lastRow >= 2) {
    var ids = sh.getRange(2, 2, lastRow - 1, 1).getValues();
    for (var q = 0; q < ids.length; q++) {
      if (str(ids[q][0]) === idSubmit) {
        return jsonOut({ status: "success", duplicate: true, id_submit: idSubmit,
          message: "Data ini sudah tersimpan sebelumnya." });
      }
    }
  }

  // Validasi kompetensi terhadap Master_Competency (segarkan cache sekali bila ada yang tidak cocok).
  var master;
  try { master = getCompetencyMaster(false); } catch (eM) { return fail("E_KOMPETENSI_MASTER", "Gagal membaca daftar kompetensi: " + eM); }
  var idx = masterIndex(master);
  var refreshed = false;

  var todayIso = Utilities.formatDate(new Date(), tz, "yyyy-MM-dd");
  var tomorrowIso = Utilities.formatDate(new Date(new Date().getTime() + 86400000), tz, "yyyy-MM-dd"); // toleransi zona waktu
  var clean = [], seenKey = {};
  for (var i = 0; i < items.length; i++) {
    var it = items[i] || {}, n = i + 1;
    var kompName = str(it.kompetensi).replace(/\s+/g, " ");
    if (kompName && !idx[kompName.toLowerCase()] && !refreshed) {
      try { idx = masterIndex(getCompetencyMaster(true)); } catch (eR) {}
      refreshed = true;
    }
    var kompetensi = idx[kompName.toLowerCase()];
    if (!kompetensi) { errors.push("Kompetensi " + n + ": '" + kompName + "' tidak ada di daftar Master_Competency."); continue; }

    // Tanggal pelatihan OPSIONAL: kosong = diizinkan; bila diisi harus valid (yyyy-MM-dd) dan tidak di masa depan.
    var dt = null, tglRaw = str(it.tanggal);
    if (tglRaw) {
      dt = parseYmdStrict(tglRaw);
      if (!dt || dt.y < 1990) { errors.push("Kompetensi '" + kompetensi + "': tanggal pelatihan tidak valid."); continue; }
      if (dt.iso > tomorrowIso) { errors.push("Kompetensi '" + kompetensi + "': tanggal pelatihan tidak boleh di masa depan."); continue; }
    }

    // Dokumen OPSIONAL: bila dilampirkan harus JPG/PDF asli, maks 2 MB.
    var b64 = str(it.file_data), bytes = null, kind = null;
    if (b64) {
      try { bytes = Utilities.base64Decode(b64); } catch (eB) { errors.push("Kompetensi '" + kompetensi + "': isi berkas rusak."); continue; }
      if (bytes.length > COMPETENCY_MAX_FILE_BYTES) { errors.push("Kompetensi '" + kompetensi + "': ukuran berkas melebihi 2 MB."); continue; }
      kind = sniffCompetencyFile(bytes);
      if (!kind.ok) { errors.push("Kompetensi '" + kompetensi + "': berkas harus berformat JPG atau PDF."); continue; }
    }

    var key = kompetensi.toLowerCase() + "|" + (dt ? dt.y + "-" + dt.mo : "x");
    if (seenKey[key]) { errors.push("Kompetensi '" + kompetensi + "' terisi dua kali" + (dt ? " untuk bulan & tahun yang sama." : " tanpa tanggal.")); continue; }
    seenKey[key] = true;

    // NIK/NOHP_NAMA KOMPETENSI_BULAN_TAHUN.ext (bulan & tahun dilewati bila tanggal kosong)
    var fileName = "";
    if (bytes) {
      var parts = [nik, kompetensi];
      if (dt) parts.push(BULAN_ID[dt.mo - 1], dt.y);
      fileName = safeFilePart(parts.join("_")) + "." + kind.ext;
    }
    clean.push({ kompetensi: kompetensi, dt: dt, bytes: bytes, mime: kind ? kind.mime : "", fileName: fileName });
  }
  if (errors.length) return fail("E_VALIDASI", errors.slice(0, 5).join(" "), { errors: errors });

  // Simpan lampiran (bila ada) ke Drive; rollback bila ada yang gagal.
  var created = [], rows = [], files = [];
  var ts = Utilities.formatDate(new Date(), tz, "yyyy-MM-dd HH:mm:ss");
  try {
    var folder = null;
    clean.forEach(function (c) {
      var url = "";
      if (c.bytes) {
        if (!folder) folder = DriveApp.getFolderById(getCompetencyFolderId());
        var file = folder.createFile(Utilities.newBlob(c.bytes, c.mime, c.fileName));
        created.push(file);
        file.setDescription("Dokumen kompetensi - " + nama + " - ID: " + idSubmit);
        try { file.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.NONE); } catch (eSh) {}
        url = file.getUrl();
        files.push({ kompetensi: c.kompetensi, file_name: c.fileName, saved: true });
      }
      rows.push([ts, idSubmit, nik, nama, dept, jabatan, title, c.kompetensi,
        c.dt ? c.dt.d : "", c.dt ? BULAN_ID[c.dt.mo - 1] : "", c.dt ? c.dt.y : "", c.fileName, url]);
    });
  } catch (errDrive) {
    created.forEach(function (f) { try { f.setTrashed(true); } catch (x) {} });
    Logger.log("Gagal simpan lampiran kompetensi: " + errDrive);
    return fail("E_DRIVE", "Gagal menyimpan dokumen ke Google Drive: " + errDrive);
  }

  try {
    var range = sh.getRange(sh.getLastRow() + 1, 1, rows.length, COMPETENCY_HEADERS.length);
    range.setNumberFormat("@");   // teks: NIK 16 digit & nol di depan HP tidak rusak
    range.setValues(rows);
    SpreadsheetApp.flush();
  } catch (errSheet) {
    created.forEach(function (f) { try { f.setTrashed(true); } catch (x) {} });
    Logger.log("Gagal tulis sheet kompetensi: " + errSheet);
    return fail("E_SERVER", "Gagal menyimpan data ke spreadsheet: " + errSheet);
  }

  return jsonOut({ status: "success", message: "Berhasil menyimpan " + rows.length + " kompetensi untuk " + nama + ".",
    id_submit: idSubmit, total_kompetensi: rows.length, timestamp: ts, files: files });
}

/**
 * Menyimpan 1 kompetensi x N karyawan (Mode Massal / Per Pelatihan).
 * Setiap peserta = 1 baris data di sheet Submit_Manpower_Competency.
 * Lampiran bisa diunggah per orang atau 1 berkas bersama (kolektif).
 */
function handleCompetencyBatch(p) {
  var idSubmit = str(p.id_submit);
  if (!idSubmit) return fail("E_VALIDASI", "ID pengiriman kosong. Muat ulang halaman.");
  if (idSubmit.length > 60) return fail("E_VALIDASI", "ID pengiriman tidak valid.");
  if (rateLimitHit_("CMP_GLOBAL", 60) > 40) return fail("E_RATE_LIMIT", "Terlalu banyak pengiriman. Coba lagi dalam satu menit.");

  var kompName = str(p.kompetensi).replace(/\s+/g, " ");
  if (!kompName) return fail("E_VALIDASI", "Nama kompetensi wajib dipilih.");

  var list = p.peserta;
  if (!Array.isArray(list) || !list.length) return fail("E_PESERTA_KOSONG", "Daftar peserta tidak boleh kosong.");
  if (list.length > 50) return fail("E_PESERTA_TERLALU_BANYAK", "Maksimal 50 peserta per pengiriman.");

  var master;
  try { master = getCompetencyMaster(false); } catch (eM) { return fail("E_KOMPETENSI_MASTER", "Gagal membaca daftar kompetensi: " + eM); }
  var idx = masterIndex(master);
  if (!idx[kompName.toLowerCase()]) {
    try { idx = masterIndex(getCompetencyMaster(true)); } catch (eR) {}
  }
  var kompetensi = idx[kompName.toLowerCase()];
  if (!kompetensi) return fail("E_VALIDASI", "Kompetensi '" + kompName + "' tidak ada di Master_Competency.");

  var ss = getSpreadsheet(), tz = ss.getSpreadsheetTimeZone() || "Asia/Jakarta";
  var tomorrowIso = Utilities.formatDate(new Date(new Date().getTime() + 86400000), tz, "yyyy-MM-dd");

  var dt = null, tglRaw = str(p.tanggal);
  if (tglRaw) {
    dt = parseYmdStrict(tglRaw);
    if (!dt || dt.y < 1990) return fail("E_VALIDASI", "Tanggal pelatihan tidak valid.");
    if (dt.iso > tomorrowIso) return fail("E_VALIDASI", "Tanggal pelatihan tidak boleh di masa depan.");
  }

  var sh = ensureCompetencySheet(ss);
  var lastRow = sh.getLastRow();
  if (lastRow >= 2) {
    var ids = sh.getRange(2, 2, lastRow - 1, 1).getValues();
    for (var q = 0; q < ids.length; q++) {
      if (str(ids[q][0]) === idSubmit) {
        return jsonOut({ status: "success", duplicate: true, id_submit: idSubmit,
          message: "Data batch ini sudah tersimpan sebelumnya." });
      }
    }
  }

  var errors = [], clean = [], seenNik = {};
  for (var i = 0; i < list.length; i++) {
    var r = list[i] || {}, n = i + 1;
    var nik = str(r.nik_nohp).replace(/[\s\-().]/g, "");
    var nama = cleanText_(r.nama, 100).replace(/\s+/g, " ");
    var dept = cleanText_(r.departemen, 100).replace(/\s+/g, " ");
    var jabatan = cleanText_(r.jabatan, 100).replace(/\s+/g, " ");
    var title = cleanText_(r.position_title, 100).replace(/\s+/g, " ");

    if (!isValidNikOrHp(nik)) errors.push("Baris " + n + ": NIK KTP (16 digit) atau Nomor HP tidak valid.");
    if (!nama) errors.push("Baris " + n + ": Nama wajib diisi.");
    if (!dept) errors.push("Baris " + n + ": Departemen wajib diisi.");
    if (!jabatan) errors.push("Baris " + n + ": Jabatan wajib diisi.");
    if (!title) errors.push("Baris " + n + ": Position Title wajib diisi.");

    var key = nik.toLowerCase();
    if (seenNik[key]) errors.push("Baris " + n + ": NIK/HP " + nik + " terdaftar dua kali.");
    seenNik[key] = true;

    var b64 = str(r.file_data), bytes = null, kind = null, fileName = "";
    if (b64) {
      try { bytes = Utilities.base64Decode(b64); } catch (eB) { errors.push("Baris " + n + ": Berkas rusak."); }
      if (bytes && bytes.length > COMPETENCY_MAX_FILE_BYTES) errors.push("Baris " + n + ": Berkas melebihi 2 MB.");
      if (bytes) {
        kind = sniffCompetencyFile(bytes);
        if (!kind.ok) errors.push("Baris " + n + ": Berkas harus JPG atau PDF.");
        else {
          var parts = [nik, kompetensi];
          if (dt) parts.push(BULAN_ID[dt.mo - 1], dt.y);
          fileName = safeFilePart(parts.join("_")) + "." + kind.ext;
        }
      }
    }

    clean.push({ nik: nik, nama: nama, dept: dept, jabatan: jabatan, title: title, bytes: bytes, mime: kind ? kind.mime : "", fileName: fileName });
  }
  if (errors.length) return fail("E_VALIDASI", errors.slice(0, 5).join(" "), { errors: errors });

  var sharedBytes = null, sharedKind = null, sharedFileName = "", sharedUrl = "";
  var sharedB64 = str(p.shared_file_data);
  if (sharedB64) {
    try { sharedBytes = Utilities.base64Decode(sharedB64); } catch (eSb) { return fail("E_VALIDASI", "Berkas bersama rusak."); }
    if (sharedBytes.length > COMPETENCY_MAX_FILE_BYTES) return fail("E_VALIDASI", "Berkas bersama melebihi 2 MB.");
    sharedKind = sniffCompetencyFile(sharedBytes);
    if (!sharedKind.ok) return fail("E_VALIDASI", "Berkas bersama harus berformat JPG atau PDF.");
    var sParts = ["KOLEKTIF", kompetensi];
    if (dt) sParts.push(BULAN_ID[dt.mo - 1], dt.y);
    sharedFileName = safeFilePart(sParts.join("_")) + "." + sharedKind.ext;
  }

  var created = [], rows = [];
  var ts = Utilities.formatDate(new Date(), tz, "yyyy-MM-dd HH:mm:ss");
  try {
    var folder = null;
    if (sharedBytes) {
      folder = DriveApp.getFolderById(getCompetencyFolderId());
      var sFile = folder.createFile(Utilities.newBlob(sharedBytes, sharedKind.mime, sharedFileName));
      created.push(sFile);
      sFile.setDescription("Dokumen kolektif kompetensi: " + kompetensi + " - ID: " + idSubmit);
      try { sFile.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.NONE); } catch (eSh1) {}
      sharedUrl = sFile.getUrl();
    }

    clean.forEach(function (c) {
      var url = "", fn = "";
      if (c.bytes) {
        if (!folder) folder = DriveApp.getFolderById(getCompetencyFolderId());
        var f = folder.createFile(Utilities.newBlob(c.bytes, c.mime, c.fileName));
        created.push(f);
        f.setDescription("Dokumen kompetensi: " + kompetensi + " - " + c.nama + " - ID: " + idSubmit);
        try { f.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.NONE); } catch (eSh2) {}
        url = f.getUrl();
        fn = c.fileName;
      } else if (sharedUrl) {
        url = sharedUrl;
        fn = sharedFileName;
      }

      rows.push([ts, idSubmit, c.nik, c.nama, c.dept, c.jabatan, c.title, kompetensi,
        dt ? dt.d : "", dt ? BULAN_ID[dt.mo - 1] : "", dt ? dt.y : "", fn, url]);
    });
  } catch (errDrive) {
    created.forEach(function (f) { try { f.setTrashed(true); } catch (x) {} });
    return fail("E_DRIVE", "Gagal menyimpan berkas ke Google Drive: " + errDrive);
  }

  try {
    var range = sh.getRange(sh.getLastRow() + 1, 1, rows.length, COMPETENCY_HEADERS.length);
    range.setNumberFormat("@");
    range.setValues(rows);
    SpreadsheetApp.flush();
  } catch (errSheet) {
    created.forEach(function (f) { try { f.setTrashed(true); } catch (x) {} });
    return fail("E_SERVER", "Gagal menyimpan ke spreadsheet: " + errSheet);
  }

  return jsonOut({ status: "success", message: "Berhasil mencatat kompetensi " + kompetensi + " untuk " + rows.length + " karyawan.",
    id_submit: idSubmit, total_peserta: rows.length, timestamp: ts });
}

/** Jalankan sekali di Apps Script Editor untuk memberi izin & menguji akses sheet + folder Drive kompetensi. */
function testCompetencyAccess() {
  var msg;
  try {
    var list = getCompetencyMaster(true);
    var folder = DriveApp.getFolderById(getCompetencyFolderId());
    ensureCompetencySheet(getSpreadsheet());
    msg = "OK. Kompetensi terbaca: " + list.length + " | Folder: " + folder.getName();
  } catch (e) {
    msg = "Gagal: " + e;
  }
  Logger.log(msg);
  return msg;
}

/* =========================================================================
 * FITUR ADMIN MANAJEMEN JADWAL PELATIHAN (INTERNAL, EXTERNAL & AGENDA LUAR)
 * Autentikasi menggunakan Script Properties (salted SHA-256) + Token Sesi HMAC
 * ========================================================================= */
function bytesToHex(bytes) {
  return bytes.map(function (b) {
    var v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? "0" + v : v;
  }).join("");
}

function safeEqual(a, b) {
  var sa = String(a == null ? "" : a), sb = String(b == null ? "" : b);
  if (sa.length !== sb.length) return false;
  var diff = 0;
  for (var i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

/* ---- PBKDF2-HMAC-SHA256 (10.000 putaran) untuk hash password admin ---- */
var PBKDF2_ITERATIONS = 10000;
var SHA256_K_ = [
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
];
function utf8Bytes_(s) {
  var strUtf = unescape(encodeURIComponent(String(s == null ? "" : s)));
  var out = new Array(strUtf.length);
  for (var i = 0; i < strUtf.length; i++) out[i] = strUtf.charCodeAt(i);
  return out;
}
function sha256Bytes_(msg) {
  var len = msg.length, bitLen = len * 8;
  var padLen = ((len + 9 + 63) >> 6) << 6;
  var buf = new Array(padLen);
  for (var i = 0; i < padLen; i++) buf[i] = i < len ? (msg[i] & 0xFF) : 0;
  buf[len] = 0x80;
  var hi = Math.floor(bitLen / 4294967296), lo = bitLen >>> 0;
  buf[padLen - 8] = (hi >>> 24) & 0xFF; buf[padLen - 7] = (hi >>> 16) & 0xFF;
  buf[padLen - 6] = (hi >>> 8) & 0xFF;  buf[padLen - 5] = hi & 0xFF;
  buf[padLen - 4] = (lo >>> 24) & 0xFF; buf[padLen - 3] = (lo >>> 16) & 0xFF;
  buf[padLen - 2] = (lo >>> 8) & 0xFF;  buf[padLen - 1] = lo & 0xFF;
  var h0=0x6a09e667,h1=0xbb67ae85,h2=0x3c6ef372,h3=0xa54ff53a,h4=0x510e527f,h5=0x9b05688c,h6=0x1f83d9ab,h7=0x5be0cd19;
  var w = new Array(64);
  for (var o = 0; o < padLen; o += 64) {
    for (var i2 = 0; i2 < 16; i2++) {
      var p = o + i2 * 4;
      w[i2] = ((buf[p] << 24) | (buf[p+1] << 16) | (buf[p+2] << 8) | buf[p+3]) >>> 0;
    }
    for (var i3 = 16; i3 < 64; i3++) {
      var x = w[i3 - 15], y = w[i3 - 2];
      var s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      var s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i3] = (w[i3 - 16] + s0 + w[i3 - 7] + s1) >>> 0;
    }
    var a=h0,b=h1,c=h2,d=h3,e=h4,f=h5,g=h6,hh=h7;
    for (var r = 0; r < 64; r++) {
      var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      var ch = (e & f) ^ ((~e) & g);
      var t1 = (hh + S1 + ch + SHA256_K_[r] + w[r]) >>> 0;
      var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      var mj = (a & b) ^ (a & c) ^ (b & c);
      var t2 = (S0 + mj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0=(h0+a)>>>0; h1=(h1+b)>>>0; h2=(h2+c)>>>0; h3=(h3+d)>>>0;
    h4=(h4+e)>>>0; h5=(h5+f)>>>0; h6=(h6+g)>>>0; h7=(h7+hh)>>>0;
  }
  var hs = [h0,h1,h2,h3,h4,h5,h6,h7], out = new Array(32);
  for (var k = 0; k < 8; k++) {
    out[k*4]   = (hs[k] >>> 24) & 0xFF; out[k*4+1] = (hs[k] >>> 16) & 0xFF;
    out[k*4+2] = (hs[k] >>> 8) & 0xFF;  out[k*4+3] = hs[k] & 0xFF;
  }
  return out;
}
function hmacSha256Precomp_(keyBytes) {
  if (keyBytes.length > 64) keyBytes = sha256Bytes_(keyBytes);
  var ipad = new Array(64), opad = new Array(64);
  for (var i = 0; i < 64; i++) {
    var kb = i < keyBytes.length ? (keyBytes[i] & 0xFF) : 0;
    ipad[i] = kb ^ 0x36;
    opad[i] = kb ^ 0x5c;
  }
  return { ipad: ipad, opad: opad };
}
function hmacSha256WithPads_(pads, msgBytes) {
  var innerMsg = pads.ipad.concat(msgBytes);
  var innerHash = sha256Bytes_(innerMsg);
  return sha256Bytes_(pads.opad.concat(innerHash));
}
function pbkdf2Sha256Hex_(password, salt, iterations) {
  var pads = hmacSha256Precomp_(utf8Bytes_(password));
  var saltBytes = utf8Bytes_(salt).concat([0, 0, 0, 1]);
  var u = hmacSha256WithPads_(pads, saltBytes);
  var dk = u.slice();
  var iters = iterations || PBKDF2_ITERATIONS;
  for (var i = 1; i < iters; i++) {
    u = hmacSha256WithPads_(pads, u);
    for (var j = 0; j < 32; j++) dk[j] ^= u[j];
  }
  return bytesToHex(dk);
}

function hashAdminPassword(password, salt, algo, iter) {
  if (algo === "pbkdf2-sha256") {
    return pbkdf2Sha256Hex_(password, salt, iter || PBKDF2_ITERATIONS);
  }
  var raw = String(salt) + ":" + String(password);
  return bytesToHex(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, raw, Utilities.Charset.UTF_8));
}

function getAdminAccounts() {
  try {
    var raw = PropertiesService.getScriptProperties().getProperty(PROP_ADMIN_ACCOUNTS);
    if (!raw) return [];
    var parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

function getAuthTokenVersion() {
  var v = Number(PropertiesService.getScriptProperties().getProperty(PROP_TOKEN_VERSION));
  return isFinite(v) && v > 0 ? v : 1;
}

function bumpAuthTokenVersion() {
  var props = PropertiesService.getScriptProperties();
  props.setProperty(PROP_TOKEN_VERSION, String(getAuthTokenVersion() + 1));
}

function getOrCreateTokenSecret() {
  var props = PropertiesService.getScriptProperties();
  var sec = str(props.getProperty(PROP_TOKEN_SECRET));
  if (!sec) {
    sec = Utilities.getUuid() + "-" + Utilities.getUuid();
    props.setProperty(PROP_TOKEN_SECRET, sec);
  }
  return sec;
}

/**
 * UTILITAS SETUP (jalankan manual dari Apps Script Editor):
 * Menambahkan/memperbarui akun admin ke Script Properties dengan password ter-hash (SHA-256 + salt).
 * Role: "admin_ld" (jadwal, request, dokumen), "admin_budget" (hanya ATMP + anggaran), "superadmin" (semua + cabut sesi).
 * Contoh: setAdminCredential("admin_lnd", "PasswordBaruSangatKuat!2026", "Admin L&D", "admin_ld")
 */
function setAdminCredential(username, password, name, role) {
  var u = str(username).toLowerCase();
  var p = String(password == null ? "" : password);
  if (!u || p.length < 12) throw new Error("Username wajib diisi dan password minimal 12 karakter.");
  var accounts = getAdminAccounts().filter(function (a) { return str(a.username).toLowerCase() !== u; });
  var salt = Utilities.getUuid().replace(/-/g, "");
  accounts.push({
    username: u,
    name: str(name) || u,
    role: normalizeRole_(role),
    salt: salt,
    algo: "pbkdf2-sha256",
    iter: PBKDF2_ITERATIONS,
    hash: hashAdminPassword(p, salt, "pbkdf2-sha256", PBKDF2_ITERATIONS),
    updated_at: new Date().toISOString()
  });
  PropertiesService.getScriptProperties().setProperty(PROP_ADMIN_ACCOUNTS, JSON.stringify(accounts));
  bumpAuthTokenVersion();
  Logger.log("Kredensial admin '" + u + "' berhasil disimpan (PBKDF2 10.000 putaran) di Script Properties.");
  return true;
}

/**
 * UTILITAS SETUP (jalankan sekali dari Apps Script Editor):
 * Mereset izin seluruh file lama di kedua folder Drive menjadi PRIVATE dan melaporkan izin foldernya.
 */
function resetLegacyDrivePermissions() {
  var folderIds = [getDriveFolderId(), getCompetencyFolderId()];
  var summary = [];
  folderIds.forEach(function (fid) {
    var folder = DriveApp.getFolderById(fid);
    var access = String(folder.getSharingAccess());
    var perm = String(folder.getSharingPermission());
    try {
      if (access !== String(DriveApp.Access.PRIVATE)) {
        folder.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.NONE);
        access = String(folder.getSharingAccess());
      }
    } catch (eFolder) {
      Logger.log("Info izin folder " + fid + ": " + eFolder);
    }
    var files = folder.getFiles();
    var count = 0;
    while (files.hasNext()) {
      var f = files.next();
      try {
        f.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.NONE);
        count++;
      } catch (eFile) {
        Logger.log("Gagal reset file " + f.getName() + ": " + eFile);
      }
    }
    summary.push("Folder '" + folder.getName() + "' (access=" + access + ", perm=" + perm + "): " + count + " file diset PRIVATE.");
  });
  var out = summary.join(" | ");
  Logger.log(out);
  return out;
}

/** UTILITAS SETUP (Apps Script Editor): Menghapus akun admin dari Script Properties. */
function removeAdminCredential(username) {
  var u = str(username).toLowerCase();
  var accounts = getAdminAccounts().filter(function (a) { return str(a.username).toLowerCase() !== u; });
  PropertiesService.getScriptProperties().setProperty(PROP_ADMIN_ACCOUNTS, JSON.stringify(accounts));
  bumpAuthTokenVersion();
  return accounts.length;
}

/** UTILITAS SETUP (Apps Script Editor): Menyimpan ID Spreadsheet & Folder Drive baru ke Script Properties. */
function setSecurityResourceIds(spreadsheetId, driveFolderId, competencyFolderId) {
  var props = PropertiesService.getScriptProperties();
  if (str(spreadsheetId)) props.setProperty(PROP_SPREADSHEET_ID, str(spreadsheetId));
  if (str(driveFolderId)) props.setProperty(PROP_DRIVE_FOLDER_ID, str(driveFolderId));
  if (str(competencyFolderId)) props.setProperty(PROP_COMPETENCY_FOLDER_ID, str(competencyFolderId));
  invalidatePublicReadCaches();
  Logger.log("Resource IDs tersimpan di Script Properties.");
}

/* =========================================================================
 * HARDENING: ROLE, AUDIT LOG, RATE LIMIT, SANITASI INPUT, DISPATCH ADMIN
 * ========================================================================= */
var SHEET_AUDIT_LOG = "audit_log";
var AUDIT_HEADERS = ["Timestamp", "Actor", "Aksi", "Target", "Hasil"];
var ROLE_LD = "admin_ld", ROLE_BUDGET = "admin_budget", ROLE_SUPER = "superadmin";
var ROLES_LD = [ROLE_LD, ROLE_SUPER];
var ROLES_BUDGET = [ROLE_BUDGET, ROLE_SUPER];
var ROLES_ANY_ADMIN = [ROLE_LD, ROLE_BUDGET, ROLE_SUPER];
var LOGIN_MAX_FAIL = 5;            // gagal per username dalam jendela
var LOGIN_GLOBAL_MAX_FAIL = 30;    // gagal total (semua username) dalam jendela
var LOGIN_WINDOW_SEC = 900;        // 15 menit
var REG_MAX_FILE_BYTES = 5 * 1024 * 1024; // lampiran pendaftaran maks 5 MB

/** Normalisasi role. Role lama ("L&D Administrator") dipetakan ke admin_ld. */
function normalizeRole_(r) {
  var s = str(r).toLowerCase().replace(/[\s&\-]+/g, "_");
  if (s === "superadmin" || s === "super_admin") return ROLE_SUPER;
  if (s === "admin_budget" || s.indexOf("budget") !== -1) return ROLE_BUDGET;
  return ROLE_LD;
}

/** Bersihkan teks bebas: buang karakter kontrol, tag HTML (< >), awalan formula (= + - @), dan batasi panjang. */
function cleanText_(v, max) {
  var s = str(v)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/[<>]/g, "")
    .replace(/^[=+\-@\s]+/, "");
  return max ? s.slice(0, max) : s;
}

/** Teks tanggal yang aman (panjang dan karakter dibatasi); format akhir tetap diproses kode lama. */
function isSafeDateText_(v) {
  var t = str(v);
  return t.length > 0 && t.length <= 40 && /^[0-9A-Za-z\-\/., :]+$/.test(t);
}

/* ---- Rate limit sederhana berbasis CacheService (best-effort) ---- */
function rateLimitCount_(bucket, windowSec) {
  try {
    var raw = CacheService.getScriptCache().get("RL_" + bucket);
    if (!raw) return 0;
    var st = JSON.parse(raw);
    return (Date.now() - st.s > windowSec * 1000) ? 0 : (st.c || 0);
  } catch (e) { return 0; }
}
/** Menambah hitungan dan mengembalikan nilai terbaru. Bandingkan hasilnya dengan batas di pemanggil. */
function rateLimitHit_(bucket, windowSec) {
  try {
    var cache = CacheService.getScriptCache(), key = "RL_" + bucket, now = Date.now();
    var raw = cache.get(key), st = null;
    if (raw) { st = JSON.parse(raw); if (now - st.s > windowSec * 1000) st = null; }
    if (!st) st = { s: now, c: 0 };
    st.c++;
    var ttl = Math.max(1, Math.ceil(windowSec - (now - st.s) / 1000));
    cache.put(key, JSON.stringify(st), Math.min(21600, ttl));
    return st.c;
  } catch (e) { return 0; }
}
function rateLimitClear_(bucket) {
  try { CacheService.getScriptCache().remove("RL_" + bucket); } catch (e) {}
}

/* ---- Audit log (sheet "audit_log", hanya terlihat oleh pemilik spreadsheet) ---- */
function logAudit_(actor, aksi, target, hasil) {
  try {
    var ss = getSpreadsheet();
    var sh = ss.getSheetByName(SHEET_AUDIT_LOG);
    if (!sh) {
      sh = ss.insertSheet(SHEET_AUDIT_LOG);
      sh.getRange(1, 1, 1, AUDIT_HEADERS.length).setValues([AUDIT_HEADERS]).setFontWeight("bold");
      sh.setFrozenRows(1);
    }
    var tz = ss.getSpreadsheetTimeZone() || "Asia/Jakarta";
    var row = [
      Utilities.formatDate(new Date(), tz, "yyyy-MM-dd HH:mm:ss"),
      cleanText_(actor, 80) || "-",
      cleanText_(aksi, 60) || "-",
      cleanText_(target, 120) || "-",
      cleanText_(hasil, 120) || "-"
    ];
    var rng = sh.getRange(sh.getLastRow() + 1, 1, 1, row.length);
    rng.setNumberFormat("@");
    rng.setValues([row]);
  } catch (e) {
    Logger.log("logAudit_ gagal: " + e);
  }
}

function auditTarget_(d) {
  d = d || {};
  var t = d.id_jadwal || d.request_id || d.file_id || (d.schedule && d.schedule.id_jadwal) || d.category || "";
  if (!t && Array.isArray(d.schedules)) t = d.schedules.length + " jadwal";
  return str(t);
}
function outcomeOf_(out) {
  try {
    var o = JSON.parse(out.getContent());
    return o.status === "success" ? "OK" : "GAGAL:" + (o.code || "?");
  } catch (e) { return "?"; }
}

/** Peta aksi admin -> role yang diizinkan. Aksi yang tidak ada di sini bukan aksi admin. */
function adminActionRoles_(action) {
  switch (action) {
    case "admin_get_atmp": return ROLES_ANY_ADMIN;
    case "admin_revoke_sessions": return [ROLE_SUPER];
    case "admin_list_request_documents":
    case "admin_get_document":
    case "run_autolock":
    case "setup_autolock_trigger":
    case "admin_add_schedule":
    case "admin_edit_schedule":
    case "admin_assign_request_to_schedule":
    case "admin_batch_add_schedule":
    case "admin_delete_schedule":
    case "admin_reject_request":
    case "book_room":
    case "add_room_use":
      return ROLES_LD;
  }
  return null;
}
function adminHandler_(action, d) {
  switch (action) {
    case "admin_get_atmp": return handleAdminGetAtmp(d);
    case "admin_revoke_sessions": return handleAdminRevokeSessions(d);
    case "admin_list_request_documents": return handleAdminListRequestDocuments(d);
    case "admin_get_document": return handleAdminGetDocument(d);
    case "run_autolock": return handleAdminRunAutolock(d);
    case "setup_autolock_trigger": return handleAdminSetupAutolockTrigger(d);
    case "admin_add_schedule": return handleAdminSaveSchedule(d, "add");
    case "admin_edit_schedule": return handleAdminSaveSchedule(d, "edit");
    case "admin_assign_request_to_schedule": return handleAdminAssignRequestToSchedule(d);
    case "admin_batch_add_schedule": return handleAdminBatchAddSchedule(d);
    case "admin_delete_schedule": return handleAdminDeleteSchedule(d);
    case "admin_reject_request": return handleAdminRejectRequest(d);
    case "book_room":
    case "add_room_use": return handleAddRoomUse(d);
  }
  return null;
}

/**
 * Gerbang tunggal semua aksi admin: cek token, cek role, catat audit, lalu jalankan handler.
 * Mengembalikan null bila aksi bukan aksi admin (dilanjutkan oleh doPost).
 */
function dispatchAdminAction_(action, d) {
  var roles = adminActionRoles_(action);
  if (!roles) return null;
  var auth = verifyAdminToken(str(d && (d.admin_token || d.token)));
  if (!auth.ok) {
    if (rateLimitHit_("AUDIT_DENY", 600) <= 20) logAudit_("-", action, auditTarget_(d), "DITOLAK:" + (auth.code || "E_AUTH"));
    return fail(auth.code || "E_AUTH", auth.message);
  }
  var role = normalizeRole_(auth.role);
  if (roles.indexOf(role) === -1) {
    logAudit_(auth.username, action, auditTarget_(d), "DITOLAK:FORBIDDEN(" + role + ")");
    return fail("E_FORBIDDEN", "Akun Anda tidak memiliki izin untuk aksi ini.");
  }
  var out = adminHandler_(action, d);
  logAudit_(auth.username, action, auditTarget_(d), outcomeOf_(out));
  return out;
}

/** Login dengan pembatasan percobaan gagal (per username dan global) serta audit log. */
function authenticateAdmin_(action, p) {
  var uname = str(p && p.username).toLowerCase();
  var userKey = "LOGIN_U_" + (uname.replace(/[^a-z0-9_.@\-]/g, "") || "-").slice(0, 60);
  var globalKey = "LOGIN_ALL";
  if (rateLimitCount_(userKey, LOGIN_WINDOW_SEC) >= LOGIN_MAX_FAIL || rateLimitCount_(globalKey, LOGIN_WINDOW_SEC) >= LOGIN_GLOBAL_MAX_FAIL) {
    return { ok: false, code: "E_RATE_LIMIT", message: "Terlalu banyak percobaan login gagal. Coba lagi dalam 15 menit." };
  }
  var auth = verifyAdminAuth(p && p.username, p && p.password, true);
  if (!auth.ok) {
    var c = rateLimitHit_(userKey, LOGIN_WINDOW_SEC);
    rateLimitHit_(globalKey, LOGIN_WINDOW_SEC);
    if (auth.code !== "E_AUTH_CONFIG" && c <= LOGIN_MAX_FAIL) logAudit_(uname || "-", action, "login", "GAGAL (percobaan ke-" + c + ")");
    return auth;
  }
  rateLimitClear_(userKey);
  logAudit_(auth.username, action, "login", "OK");
  return auth;
}

function handleAdminRevokeSessions(p) {
  var auth = requireAdminSession(p);
  if (!auth.ok) return fail(auth.code || "E_AUTH", auth.message);
  bumpAuthTokenVersion();
  return jsonOut({ status: "success", message: "Semua sesi admin dicabut. Seluruh admin harus login ulang." });
}

function verifyAdminAuth(username, password, requireUsername) {
  var uIn = str(username).toLowerCase();
  var pIn = String(password == null ? "" : password);
  if (!pIn) return { ok: false, message: "Password wajib diisi." };
  if (requireUsername && !uIn) return { ok: false, message: "Username wajib diisi." };

  var accounts = getAdminAccounts();
  if (!accounts.length) {
    return {
      ok: false,
      code: "E_AUTH_CONFIG",
      message: "Akun admin belum dikonfigurasi di Script Properties. Jalankan setAdminCredential(...) di Apps Script Editor."
    };
  }

  for (var i = 0; i < accounts.length; i++) {
    var acc = accounts[i];
    if (!acc || !acc.salt || !acc.hash) continue;
    var accUser = str(acc.username).toLowerCase();
    if (uIn && accUser !== uIn) continue;
    var computed = hashAdminPassword(pIn, acc.salt, acc.algo, acc.iter);
    if (safeEqual(computed, acc.hash)) {
      // Tingkatkan otomatis akun legacy 1-putaran menjadi PBKDF2 10.000 putaran saat login sukses
      if (acc.algo !== "pbkdf2-sha256" || Number(acc.iter) < PBKDF2_ITERATIONS) {
        try {
          var newSalt = Utilities.getUuid().replace(/-/g, "");
          acc.salt = newSalt;
          acc.algo = "pbkdf2-sha256";
          acc.iter = PBKDF2_ITERATIONS;
          acc.hash = hashAdminPassword(pIn, newSalt, "pbkdf2-sha256", PBKDF2_ITERATIONS);
          acc.updated_at = new Date().toISOString();
          PropertiesService.getScriptProperties().setProperty(PROP_ADMIN_ACCOUNTS, JSON.stringify(accounts));
        } catch (eUpg) {}
      }
      return {
        ok: true,
        username: acc.username,
        name: acc.name || acc.username,
        role: normalizeRole_(acc.role)
      };
    }
  }
  return { ok: false, message: "Username atau password admin tidak sesuai." };
}

function createAdminToken(admin) {
  var now = Date.now();
  var payloadObj = {
    u: admin.username,
    n: admin.name,
    r: admin.role,
    v: getAuthTokenVersion(),
    iat: now,
    exp: now + ADMIN_TOKEN_TTL_MS
  };
  var payloadB64 = Utilities.base64EncodeWebSafe(JSON.stringify(payloadObj));
  var sigBytes = Utilities.computeHmacSha256Signature(payloadB64, getOrCreateTokenSecret());
  var sigB64 = Utilities.base64EncodeWebSafe(sigBytes);
  return payloadB64 + "." + sigB64;
}

function verifyAdminToken(token) {
  var tok = str(token);
  if (!tok || tok.indexOf(".") === -1) return { ok: false, code: "E_AUTH", message: "Sesi admin tidak valid atau belum login." };
  var parts = tok.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, code: "E_AUTH", message: "Format token sesi admin tidak valid." };
  try {
    var expectedSig = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(parts[0], getOrCreateTokenSecret()));
    if (!safeEqual(parts[1], expectedSig)) {
      return { ok: false, code: "E_AUTH", message: "Token sesi admin tidak valid." };
    }
    var payloadStr = Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString("UTF-8");
    var data = JSON.parse(payloadStr);
    if (!data || !data.exp || Date.now() > Number(data.exp)) {
      return { ok: false, code: "E_TOKEN_EXPIRED", message: "Sesi admin telah berakhir. Silakan login ulang." };
    }
    if (Number(data.v) !== getAuthTokenVersion()) {
      return { ok: false, code: "E_TOKEN_REVOKED", message: "Sesi admin telah dicabut karena perubahan kredensial. Silakan login ulang." };
    }
    return {
      ok: true,
      username: data.u || "admin",
      name: data.n || data.u || "Admin L&D",
      role: data.r || "L&D Administrator"
    };
  } catch (e) {
    return { ok: false, code: "E_AUTH", message: "Gagal memverifikasi sesi admin." };
  }
}

function requireAdminSession(p) {
  var tok = str(p && (p.admin_token || p.token));
  return verifyAdminToken(tok);
}

function handleAdminLogin(p) {
  var auth = authenticateAdmin_("admin_login", p);
  if (!auth.ok) return fail(auth.code || "E_AUTH", auth.message);
  var token = createAdminToken(auth);
  return jsonOut({
    status: "success",
    message: "Login Admin berhasil.",
    token: token,
    expires_in: Math.floor(ADMIN_TOKEN_TTL_MS / 1000),
    admin: { username: auth.username, name: auth.name, role: auth.role }
  });
}

function handleAdminVerifyPassword(p) {
  var auth = authenticateAdmin_("admin_verify_password", p);
  if (!auth.ok) return fail(auth.code || "E_AUTH", auth.message);
  var token = createAdminToken(auth);
  return jsonOut({
    status: "success",
    verified: true,
    token: token,
    expires_in: Math.floor(ADMIN_TOKEN_TTL_MS / 1000),
    admin: { username: auth.username, name: auth.name, role: auth.role }
  });
}

function handleAdminGetAtmp(p) {
  var auth = requireAdminSession(p);
  if (!auth.ok) return fail(auth.code || "E_AUTH", auth.message);
  var canBudget = ROLES_BUDGET.indexOf(normalizeRole_(auth.role)) !== -1;
  try {
    var ssAtmp = getSpreadsheet();
    var tzAtmp = ssAtmp.getSpreadsheetTimeZone() || "Asia/Jakarta";
    return jsonOut({
      status: "success",
      source: SHEET_ATMP,
      data: loadAtmpSheet(ssAtmp, tzAtmp, canBudget),
      can_view_budget: canBudget,
      generated_at: new Date().toISOString()
    });
  } catch (errAtmp) {
    return fail("E_SERVER", "Gagal membaca sheet " + SHEET_ATMP + ": " + errAtmp);
  }
}

function extractDriveFileId(urlOrId) {
  var s = str(urlOrId);
  if (!s) return "";
  var m = s.match(/\/d\/([a-zA-Z0-9_-]{15,})/) || s.match(/[?&]id=([a-zA-Z0-9_-]{15,})/) || s.match(/^([a-zA-Z0-9_-]{15,})$/);
  return m ? m[1] : "";
}

function isFileInAllowedFolders(file) {
  var allowed = {};
  allowed[getDriveFolderId()] = true;
  allowed[getCompetencyFolderId()] = true;
  var parents = file.getParents();
  while (parents.hasNext()) {
    if (allowed[parents.next().getId()]) return true;
  }
  return false;
}

function handleAdminListRequestDocuments(p) {
  var auth = requireAdminSession(p);
  if (!auth.ok) return fail(auth.code || "E_AUTH", auth.message);
  try {
    var ss = getSpreadsheet();
    var shP = ss.getSheetByName(SHEET_PENDAFTARAN);
    if (!shP || shP.getLastRow() < 2) return jsonOut({ status: "success", documents: {} });
    var regs = readPendaftaran(shP);
    var docs = {};
    regs.forEach(function (r) {
      var idJ = str(r[8]), link = str(r[14]);
      if (!link || link === "-") return;
      var key = idJ || ("REQ-" + str(r[1]));
      if (!docs[key]) {
        docs[key] = {
          id_jadwal: key,
          id_booking: str(r[1]),
          file_id: extractDriveFileId(link),
          url: link
        };
      }
    });
    return jsonOut({ status: "success", documents: docs });
  } catch (err) {
    return fail("E_SERVER", "Gagal memuat daftar dokumen: " + err);
  }
}

function handleAdminGetDocument(p) {
  var auth = requireAdminSession(p);
  if (!auth.ok) return fail(auth.code || "E_AUTH", auth.message);
  var fileId = extractDriveFileId(p.file_id || p.url);
  if (!fileId) return fail("E_VALIDASI", "ID file atau URL Drive tidak valid.");
  try {
    var file = DriveApp.getFileById(fileId);
    if (!isFileInAllowedFolders(file)) {
      return fail("E_FORBIDDEN", "File berada di luar folder L&D yang diizinkan.");
    }
    var size = file.getSize();
    if (size > 5 * 1024 * 1024) {
      return fail("E_FILE_TOO_LARGE", "Ukuran file melebihi 5 MB.");
    }
    var blob = file.getBlob();
    return jsonOut({
      status: "success",
      file_id: fileId,
      file_name: file.getName(),
      mime_type: blob.getContentType() || "application/pdf",
      size: size,
      base64: Utilities.base64Encode(blob.getBytes())
    });
  } catch (err) {
    return fail("E_DRIVE", "Gagal membuka dokumen dari Drive: " + err);
  }
}

function handleAdminRunAutolock(p) {
  var auth = requireAdminSession(p);
  if (!auth.ok) return fail(auth.code || "E_AUTH", auth.message);
  var resMsg = autoLockSchedulesH1();
  return jsonOut({ status: "success", message: resMsg, timestamp: new Date().toISOString() });
}

function handleAdminSetupAutolockTrigger(p) {
  var auth = requireAdminSession(p);
  if (!auth.ok) return fail(auth.code || "E_AUTH", auth.message);
  var resTrig = setupDailyAutoLockTrigger();
  return jsonOut({ status: "success", message: resTrig, timestamp: new Date().toISOString() });
}

function resolveAdminTargetSheet(ss, category) {
  var cat = str(category).toLowerCase();
  var shName = SHEET_JADWAL;
  var isEventSheet = false;
  if (cat === "external_training" || cat === "external") {
    shName = SHEET_EXTERNAL_SCHEDULE;
  } else if (cat === "agenda_event" || cat === "event" || cat === "agenda_luar") {
    shName = SHEET_AGENDA_LUAR;
    isEventSheet = true;
  }
  var sh = ss.getSheetByName(shName);
  if (!sh) {
    sh = ss.insertSheet(shName);
    if (isEventSheet) {
      sh.getRange(1, 1, 1, 14).setValues([[
        "ID_Jadwal", "START", "END", "AGENDA", "PIC", "LOCATION", "STATUS", "Deskripsi_Pelatihan",
        "Start Hour", "BATCH", "Kuota", "Sisa Kuota", "Duration_Day", "Duration_Hour"
      ]]).setFontWeight("bold");
    } else {
      sh.getRange(1, 1, 1, 14).setValues([[
        "ID_Jadwal", "START", "END", "Duration_Day", "Duration_Hour", "Start Hour",
        "AGENDA", "PIC", "ROOM", "BATCH", "Kuota", "Sisa Kuota", "STATUS", "Deskripsi"
      ]]).setFontWeight("bold");
    }
    sh.setFrozenRows(1);
  }
  return { sheet: sh, sheetName: shName, isEventSheet: isEventSheet, category: cat || "internal" };
}

function parseDateInputForSheet(val) {
  var s = str(val);
  if (!s) return "";
  var ymd = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (ymd) return new Date(+ymd[1], +ymd[2] - 1, +ymd[3]);
  var dmy = /^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/.exec(s);
  if (dmy) return new Date(+dmy[3], +dmy[2] - 1, +dmy[1]);
  var p = Date.parse(s);
  if (!isNaN(p)) return new Date(p);
  return s;
}

function generateAutoScheduleIdServer(sh, category, tz, seqOffset) {
  var prefix = "JDW";
  var cat = str(category).toLowerCase();
  if (cat === "external_training" || cat === "external") prefix = "EXT";
  else if (cat === "agenda_event" || cat === "event") prefix = "EVT";

  var ym = Utilities.formatDate(new Date(), tz || "Asia/Jakarta", "yyyyMM");
  var lastRow = sh ? sh.getLastRow() : 1;
  var existingIds = {};
  if (sh && lastRow >= 2) {
    var colA = sh.getRange(2, 1, lastRow - 1, 1).getValues();
    for (var i = 0; i < colA.length; i++) {
      var idVal = str(colA[i][0]).toUpperCase();
      if (idVal) existingIds[idVal] = true;
    }
  }
  var num = Math.max(1, lastRow) + (seqOffset || 0);
  var candidate = "";
  do {
    var numStr = ("000" + num).slice(-3);
    candidate = prefix + "-" + ym + "-" + numStr;
    num++;
  } while (existingIds[candidate]);
  return candidate;
}

function saveSingleScheduleToSheet(ss, tz, item, mode, seqOffset) {
  var cat = str(item.category || item.source_type || "internal").toLowerCase();
  var target = resolveAdminTargetSheet(ss, cat);
  var sh = target.sheet;

  var agenda = cleanText_(item.agenda || item.nama_pelatihan, 200);
  if (!agenda) throw new Error("Nama pelatihan / agenda wajib diisi.");

  var idJadwal = str(item.id_jadwal);
  if (!idJadwal || idJadwal.toUpperCase() === "AUTO") {
    idJadwal = generateAutoScheduleIdServer(sh, cat, tz, seqOffset || 0);
  }
  var origId = str(item.original_id || idJadwal);
  var origAgenda = str(item.original_agenda || agenda);

  var startObj = parseDateInputForSheet(item.start || item.tanggal_mulai);
  var endObj = parseDateInputForSheet(item.end || item.tanggal_selesai || item.start || item.tanggal_mulai);
  if (startObj instanceof Date && endObj instanceof Date && endObj.getTime() < startObj.getTime()) {
    endObj = new Date(startObj.getTime());
  }

  var dDay = parseInt(item.duration_day || item.dDay, 10);
  var dHour = parseInt(item.duration_hour || item.dHour, 10);
  if ((isNaN(dDay) || dDay <= 0) && (startObj instanceof Date) && (endObj instanceof Date)) {
    dDay = Math.max(1, Math.round((endObj.getTime() - startObj.getTime()) / 86400000) + 1);
  }
  if (isNaN(dDay) || dDay <= 0) dDay = 1;
  if (isNaN(dHour) || dHour <= 0) dHour = dDay * 8;

  var parsedH = parseGasStartHour(item.start_hour || item.waktu_mulai || "08:00", tz);
  var startHourStr = parsedH.formatted || "08:00";
  var pic = cleanText_(item.pic || "Tim L&D Pani Gold Project", 150);
  var room = cleanText_(item.room || item.ruangan || "Gold Room", 80);
  var batch = cleanText_(item.batch || (target.isEventSheet ? "Agenda Event" : "Batch 1"), 60);
  var kuota = item.kuota !== undefined && item.kuota !== "" ? Math.max(0, Number(item.kuota) || 0) : (target.isEventSheet ? 0 : 30);
  var rawSisaNum = (item.sisa_kuota !== undefined && item.sisa_kuota !== "" && item.sisa_kuota !== null) ? Number(item.sisa_kuota) : NaN;
  var sisa = !isNaN(rawSisaNum) ? Math.max(0, rawSisaNum) : kuota;
  var status = cleanText_(item.status || "Buka", 60);
  var deskripsi = cleanText_(item.deskripsi || "", 1000);

  var lastRow = sh.getLastRow();
  var lastCol = Math.max(14, sh.getLastColumn());

  if (target.isEventSheet) {
    var targetRowEv = -1;
    if (mode === "edit" && lastRow >= 2) {
      var evVals = sh.getRange(2, 1, lastRow - 1, Math.min(8, lastCol)).getValues();
      for (var i = 0; i < evVals.length; i++) {
        var rId = str(evVals[i][0]);
        var rAg = str(evVals[i][3]);
        if ((origId && rId && rId.toLowerCase() === origId.toLowerCase()) ||
            (idJadwal && rId && rId.toLowerCase() === idJadwal.toLowerCase())) {
          targetRowEv = i + 2;
          break;
        }
      }
      if (targetRowEv === -1 && origAgenda) {
        for (var i2 = 0; i2 < evVals.length; i2++) {
          if (str(evVals[i2][3]).toLowerCase() === origAgenda.toLowerCase()) {
            targetRowEv = i2 + 2;
            break;
          }
        }
      }
    }

    var evRowData = [
      idJadwal,
      startObj || "",
      endObj || "",
      agenda,
      pic,
      room,
      status,
      deskripsi,
      startHourStr,
      batch,
      kuota,
      sisa,
      dDay,
      dHour
    ];

    if (targetRowEv !== -1) {
      sh.getRange(targetRowEv, 1, 1, evRowData.length).setValues([evRowData]);
    } else {
      sh.getRange(lastRow + 1, 1, 1, evRowData.length).setValues([evRowData]);
    }
  } else {
    var headerVals = lastRow >= 1 ? sh.getRange(1, 1, 1, lastCol).getValues()[0] : [];
    function findCol(regex, defIdx) {
      for (var c = 0; c < headerVals.length; c++) {
        if (regex.test(str(headerVals[c]))) return c;
      }
      return defIdx;
    }
    var cId = findCol(/^(id_jadwal|id)/i, 0);
    var cStart = findCol(/^start$/i, 1);
    var cEnd = findCol(/^end$/i, 2);
    var cDDay = findCol(/^(duration_day|durasi_hari)/i, 3);
    var cDHour = findCol(/^(duration_hour|durasi_jam)/i, 4);
    var cStartHour = findCol(/^(start[\s_]?hour|jam[\s_]?mulai|waktu[\s_]?mulai)/i, 5);
    var hasStartHour = (cStartHour !== -1);
    var cAgenda = findCol(/^(agenda|nama_pelatihan|pelatihan|program)/i, hasStartHour ? 6 : 5);
    var cPic = findCol(/^(pic|instruktur|trainer)/i, hasStartHour ? 7 : 6);
    var cRoom = findCol(/^(room|ruangan)/i, hasStartHour ? 8 : 7);
    var cBatch = findCol(/^(batch|angkatan)/i, hasStartHour ? 9 : 8);
    var cKuota = findCol(/^(kuota|quota)/i, hasStartHour ? 10 : 9);
    var cSisa = findCol(/^(sisa[\s_]?kuota|sisa)/i, hasStartHour ? 11 : 10);
    var cStatus = findCol(/^status(?![\s_]*jadwal)/i, hasStartHour ? 12 : 11);
    var cDesc = findCol(/^(deskripsi|desc)/i, hasStartHour ? 13 : 12);
    var cStatusJadwal = findCol(/^(status[\s_]?jadwal|realisasi|keterangan[\s_]?jadwal)/i, -1);
    var cPlanStart = findCol(/^(plan[\s_]?start|tanggal[\s_]?rencana|jadwal[\s_]?awal|start[\s_]?awal)/i, -1);
    var cPlanEnd = findCol(/^(plan[\s_]?end|tanggal[\s_]?selesai[\s_]?rencana|end[\s_]?awal)/i, -1);

    var targetRow = -1;
    if (mode === "edit" && lastRow >= 2) {
      var jVals = sh.getRange(2, 1, lastRow - 1, lastCol).getValues();
      for (var j = 0; j < jVals.length; j++) {
        var rowId = str(jVals[j][cId]);
        if ((origId && rowId && rowId.toLowerCase() === origId.toLowerCase()) ||
            (idJadwal && rowId && rowId.toLowerCase() === idJadwal.toLowerCase())) {
          targetRow = j + 2;
          break;
        }
      }
      if (targetRow === -1 && origAgenda) {
        for (var j2 = 0; j2 < jVals.length; j2++) {
          if (str(jVals[j2][cAgenda]).toLowerCase() === origAgenda.toLowerCase()) {
            targetRow = j2 + 2;
            break;
          }
        }
      }
    }

    var maxIdx = Math.max(cId, cStart, cEnd, cDDay, cDHour, cStartHour, cAgenda, cPic, cRoom, cBatch, cKuota, cSisa, cStatus, cDesc, cStatusJadwal, cPlanStart, cPlanEnd);
    var rowArr = new Array(maxIdx + 1);
    for (var k = 0; k < rowArr.length; k++) rowArr[k] = "";

    var prevStartObj = null;
    var prevEndObj = null;
    if (targetRow !== -1) {
      var existingRow = sh.getRange(targetRow, 1, 1, maxIdx + 1).getValues()[0];
      for (var k2 = 0; k2 < existingRow.length; k2++) rowArr[k2] = existingRow[k2];
      prevStartObj = parseDateInputForSheet(existingRow[cStart]);
      prevEndObj = parseDateInputForSheet(existingRow[cEnd]);
    }

    rowArr[cId] = idJadwal;
    rowArr[cStart] = startObj || "";
    rowArr[cEnd] = endObj || "";
    if (cDDay !== -1) rowArr[cDDay] = dDay;
    if (cDHour !== -1) rowArr[cDHour] = dHour;
    if (cStartHour !== -1) rowArr[cStartHour] = startHourStr;
    rowArr[cAgenda] = agenda;
    if (cPic !== -1) rowArr[cPic] = pic;
    if (cRoom !== -1) rowArr[cRoom] = room;
    if (cBatch !== -1) rowArr[cBatch] = batch;
    if (cKuota !== -1) rowArr[cKuota] = kuota;
    if (cSisa !== -1) rowArr[cSisa] = sisa;
    if (cStatus !== -1) rowArr[cStatus] = status;
    if (cDesc !== -1) rowArr[cDesc] = deskripsi;

    if (cPlanStart !== -1) {
      if (item.plan_start !== undefined && str(item.plan_start)) {
        var psVal = cleanText_(item.plan_start, 40);
        rowArr[cPlanStart] = (isSafeDateText_(psVal) && parseDateInputForSheet(psVal)) || "";
      } else if (targetRow !== -1 && !str(rowArr[cPlanStart]) && prevStartObj && startObj) {
        var prevDayKey = Utilities.formatDate(prevStartObj, tz, "yyyy-MM-dd");
        var newDayKey = Utilities.formatDate(startObj, tz, "yyyy-MM-dd");
        if (prevDayKey !== newDayKey) {
          rowArr[cPlanStart] = prevStartObj;
          if (cPlanEnd !== -1 && !str(rowArr[cPlanEnd]) && prevEndObj) {
            rowArr[cPlanEnd] = prevEndObj;
          }
        }
      }
    }
    if (cPlanEnd !== -1 && item.plan_end !== undefined && str(item.plan_end)) {
      var peVal = cleanText_(item.plan_end, 40);
      rowArr[cPlanEnd] = (isSafeDateText_(peVal) && parseDateInputForSheet(peVal)) || "";
    }
    if (cStatusJadwal !== -1 && item.status_jadwal !== undefined) {
      rowArr[cStatusJadwal] = cleanText_(item.status_jadwal, 60);
    }

    var writeRowIdx = targetRow !== -1 ? targetRow : (lastRow + 1);
    if (cStartHour !== -1) {
      sh.getRange(writeRowIdx, cStartHour + 1).setNumberFormat("@");
    }
    sh.getRange(writeRowIdx, 1, 1, rowArr.length).setValues([rowArr]);
  }

  var fmtStart = (startObj instanceof Date) ? Utilities.formatDate(startObj, tz, "dd-MMM-yyyy") : str(startObj);
  var fmtEnd = (endObj instanceof Date) ? Utilities.formatDate(endObj, tz, "dd-MMM-yyyy") : str(endObj);

  return {
    id_jadwal: idJadwal,
    category: target.category,
    start: fmtStart,
    end: fmtEnd,
    duration_day: dDay,
    duration_hour: dHour,
    duration: dDay + " Hari (" + dHour + " Jam)",
    start_hour: startHourStr,
    start_minutes: parsedH.minutes,
    agenda: agenda,
    pic: pic,
    room: room,
    batch: batch,
    kuota: kuota,
    sisa_kuota: sisa,
    status: status,
    status_jadwal: cleanText_(item.status_jadwal || "", 60),
    deskripsi: deskripsi
  };
}

function handleAdminSaveSchedule(p, mode) {
  try {
    var auth = requireAdminSession(p);
    if (!auth.ok) return fail(auth.code || "E_AUTH", auth.message);
    var ss = getSpreadsheet();
    var tz = ss.getSpreadsheetTimeZone() || "Asia/Jakarta";
    var item = p.schedule || p;
    var syncReqId = str(p.sync_request_id || item.sync_request_id);
    var shP = null, participantRows = [];
    if (syncReqId) {
      shP = ss.getSheetByName(SHEET_PENDAFTARAN);
      if (!shP || shP.getLastRow() < 2) {
        return fail("E_REQUEST_NOT_FOUND", "Data peserta request " + syncReqId + " tidak ditemukan.");
      }
      var pLastRow = shP.getLastRow();
      var pVals = shP.getRange(2, 1, pLastRow - 1, 12).getValues();
      for (var pi = 0; pi < pVals.length; pi++) {
        if (isRequestRegistrationRow(pVals[pi], syncReqId)) {
          participantRows.push(pi + 2);
        }
      }
      if (!participantRows.length) {
        return fail("E_REQUEST_NOT_FOUND", "Peserta untuk request " + syncReqId + " tidak ditemukan; jadwal belum dibuat.");
      }
    }

    var saved = saveSingleScheduleToSheet(ss, tz, item, mode || "add", 0);
    for (var syncIdx = 0; syncIdx < participantRows.length; syncIdx++) {
      var participantRow = participantRows[syncIdx];
      shP.getRange(participantRow, 9).setValue(saved.id_jadwal);
      if (saved.start) shP.getRange(participantRow, 11).setValue(saved.start);
      if (saved.end) shP.getRange(participantRow, 12).setValue(saved.end);
    }

    SpreadsheetApp.flush();
    invalidatePublicReadCaches();
    return jsonOut({
      status: "success",
      mode: mode,
      schedule: saved,
      synced_participants: participantRows.length,
      message: mode === "edit"
        ? "Jadwal pelatihan '" + saved.agenda + "' berhasil diperbarui."
        : "Jadwal pelatihan '" + saved.agenda + "' berhasil ditambahkan (ID: " + saved.id_jadwal + ")."
    });
  } catch (err) {
    return fail("E_SERVER", "Gagal menyimpan jadwal: " + err);
  }
}

function handleAdminAssignRequestToSchedule(p) {
  try {
    var auth = requireAdminSession(p);
    if (!auth.ok) return fail(auth.code || "E_AUTH", auth.message);
    var ss = getSpreadsheet();
    var tz = ss.getSpreadsheetTimeZone() || "Asia/Jakarta";

    var requestId = str(p.request_id);
    var scheduleId = str(p.schedule_id);
    if (!/^(REQ-|CUSTOM)/i.test(requestId)) return fail("E_VALIDASI", "ID request tidak valid.");
    if (!scheduleId || /^(REQ-|CUSTOM)/i.test(scheduleId)) return fail("E_VALIDASI", "Pilih jadwal resmi yang valid.");

    var shJ = ss.getSheetByName(SHEET_JADWAL);
    var shP = ss.getSheetByName(SHEET_PENDAFTARAN);
    if (!shJ) return fail("E_SHEET_JADWAL", "Sheet '" + SHEET_JADWAL + "' tidak ditemukan.");
    if (!shP || shP.getLastRow() < 2) return fail("E_NOT_FOUND", "Data peserta request tidak ditemukan.");

    var schedules = loadJadwal(shJ, tz);
    var target = null;
    for (var si = 0; si < schedules.length; si++) {
      if (schedules[si].id && schedules[si].id.toLowerCase() === scheduleId.toLowerCase()) {
        target = schedules[si];
        break;
      }
    }
    if (!target) return fail("E_JADWAL_TIDAK_ADA", "Jadwal tujuan tidak ditemukan.");
    if (isClosed(target.status) || isRegistrationClosedH1(target.startRaw, tz)) {
      return fail("E_JADWAL_DITUTUP", "Jadwal tujuan sudah ditutup atau telah melewati batas pendaftaran.");
    }
    if (!target.startRaw) return fail("E_VALIDASI", "Jadwal tujuan belum memiliki tanggal resmi.");
    if (!(target.kuota > 0)) return fail("E_VALIDASI", "Kuota jadwal tujuan belum ditetapkan.");

    var dataStart = firstDataRow(shP);
    var pLastRow = shP.getLastRow();
    var pVals = shP.getRange(dataStart, 1, pLastRow - dataStart + 1, Math.max(14, shP.getLastColumn())).getValues();
    var regs = readPendaftaran(shP);
    var participantRows = [];
    var targetCount = 0;
    var targetEmployees = {};
    for (var ri = 0; ri < regs.length; ri++) {
      var regId = str(regs[ri][8]);
      if (regId.toLowerCase() === scheduleId.toLowerCase() && !isRejected(str(regs[ri][13]))) {
        targetCount++;
        var targetEmployeeId = str(regs[ri][2]).toLowerCase();
        if (targetEmployeeId) targetEmployees[targetEmployeeId] = true;
      }
    }

    var incomingEmployees = {};
    var requestTitle = "";
    for (var pi = 0; pi < pVals.length; pi++) {
      if (!isRequestRegistrationRow(pVals[pi], requestId) || isRejected(str(pVals[pi][13]))) continue;
      var participantTitle = str(pVals[pi][9]).toLowerCase().replace(/[^a-z0-9]/g, "");
      if (participantTitle && requestTitle && participantTitle !== requestTitle) {
        return fail("E_VALIDASI", "Peserta request memiliki nama pelatihan yang berbeda; gabungkan request secara terpisah.");
      }
      if (participantTitle) requestTitle = participantTitle;
      var employeeId = str(pVals[pi][2]).toLowerCase();
      if (employeeId && (targetEmployees[employeeId] || incomingEmployees[employeeId])) {
        return fail("E_PESERTA_DUPLIKAT", "Ada peserta request yang sudah terdaftar pada jadwal tujuan. Hapus duplikasi sebelum menggabungkan.");
      }
      if (employeeId) incomingEmployees[employeeId] = true;
      participantRows.push(dataStart + pi);
    }
    if (!participantRows.length) return fail("E_REQUEST_NOT_FOUND", "Peserta aktif untuk request " + requestId + " tidak ditemukan.");
    var targetTitle = str(target.agenda).toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!requestTitle || requestTitle !== targetTitle) {
      return fail("E_VALIDASI", "Jadwal tujuan harus memiliki nama pelatihan yang sama dengan request.");
    }
    if (targetCount + participantRows.length > target.kuota) {
      return fail("E_KUOTA_KURANG", "Kuota jadwal tujuan tidak cukup. Sisa kuota " + Math.max(0, target.kuota - targetCount) + ", sedangkan peserta request " + participantRows.length + ".");
    }

    var startDate = fmtDate(target.startRaw, tz);
    var endDate = fmtDate(target.endRaw || target.startRaw, tz);
    for (var moveIdx = 0; moveIdx < participantRows.length; moveIdx++) {
      var participantRow = participantRows[moveIdx];
      shP.getRange(participantRow, 9).setValue(target.id);
      shP.getRange(participantRow, 11).setValue(startDate);
      shP.getRange(participantRow, 12).setValue(endDate);
    }

    var remaining = Math.max(0, target.kuota - targetCount - participantRows.length);
    var scheduleLastCol = Math.max(14, shJ.getLastColumn());
    var scheduleHeaders = shJ.getRange(1, 1, 1, scheduleLastCol).getValues()[0];
    function findScheduleCol(regex, fallback) {
      for (var col = 0; col < scheduleHeaders.length; col++) {
        if (regex.test(str(scheduleHeaders[col]))) return col;
      }
      return fallback;
    }
    var cSisa = findScheduleCol(/^(sisa[\s_]?kuota|sisa)/i, 11);
    var cStatus = findScheduleCol(/^status(?![\s_]?jadwal)/i, 12);
    shJ.getRange(target.row, cSisa + 1).setValue(remaining);
    if (cStatus !== -1 && cStatus !== 12) {
      var targetStatus = remaining === 0 ? "Penuh" : (/^penuh$/i.test(target.status) ? "Buka" : target.status);
      shJ.getRange(target.row, cStatus + 1).setValue(targetStatus);
    } else if (remaining === 0) {
      shJ.getRange(target.row, cStatus + 1).setValue("Penuh");
    } else if (/^penuh$/i.test(target.status)) {
      shJ.getRange(target.row, cStatus + 1).setValue("Buka");
    }

    SpreadsheetApp.flush();
    invalidatePublicReadCaches();
    var dates = sanitizeJadwalDates(target.startRaw, target.endRaw || target.startRaw, target.dHour, tz);
    return jsonOut({
      status: "success",
      schedule: {
        id_jadwal: target.id,
        category: "internal",
        start: dates.start,
        end: dates.end,
        duration_day: parseInt(target.dDay, 10) || 0,
        duration_hour: parseInt(target.dHour, 10) || 0,
        duration: computeSmartDuration(target.dDay, target.dHour, target.startRaw, target.endRaw),
        start_hour: target.startHour,
        start_minutes: target.startMinutes,
        agenda: target.agenda,
        pic: target.pic,
        room: target.room,
        batch: target.batch,
        kuota: target.kuota,
        sisa_kuota: remaining,
        total_terdaftar: targetCount + participantRows.length,
        status: remaining === 0 ? "Penuh" : target.status,
        peserta: []
      },
      synced_participants: participantRows.length,
      message: participantRows.length + " peserta berhasil digabungkan ke jadwal " + target.id + "."
    });
  } catch (err) {
    return fail("E_SERVER", "Gagal menggabungkan peserta ke jadwal: " + err);
  }
}

function handleAdminBatchAddSchedule(p) {
  try {
    var auth = requireAdminSession(p);
    if (!auth.ok) return fail(auth.code || "E_AUTH", auth.message);
    var ss = getSpreadsheet();
    var tz = ss.getSpreadsheetTimeZone() || "Asia/Jakarta";
    var list = p.schedules;
    if (!Array.isArray(list) || !list.length) {
      return fail("E_VALIDASI", "Daftar jadwal batch tidak boleh kosong.");
    }
    if (list.length > 50) {
      return fail("E_VALIDASI", "Maksimal 50 jadwal per pengiriman batch.");
    }
    var savedList = [];
    for (var i = 0; i < list.length; i++) {
      var it = list[i] || {};
      if (!it.category && p.category) it.category = p.category;
      var saved = saveSingleScheduleToSheet(ss, tz, it, "add", i);
      savedList.push(saved);
    }
    SpreadsheetApp.flush();
    invalidatePublicReadCaches();
    return jsonOut({
      status: "success",
      total_added: savedList.length,
      schedules: savedList,
      message: "Berhasil menambahkan " + savedList.length + " jadwal pelatihan secara batch."
    });
  } catch (err) {
    return fail("E_SERVER", "Gagal menyimpan batch jadwal: " + err);
  }
}

function handleAdminRejectRequest(p) {
  try {
    var auth = requireAdminSession(p);
    if (!auth.ok) return fail(auth.code || "E_AUTH", auth.message);
    var ss = getSpreadsheet();
    var pwd = str(p.password || p.admin_password);
    if (!pwd) return fail("E_PASSWORD_REQUIRED", "Password admin wajib dimasukkan untuk menolak request.");
    var pwdCheck = authenticateAdmin_("admin_reject_request_pwd", { username: auth.username, password: pwd });
    if (!pwdCheck.ok) return fail(pwdCheck.code || "E_AUTH", pwdCheck.code === "E_RATE_LIMIT" ? pwdCheck.message : "Password admin salah! Penolakan request dibatalkan.");

    var reqId = str(p.request_id || p.id_jadwal);
    if (!/^(REQ-|CUSTOM)/i.test(reqId)) return fail("E_VALIDASI", "ID request tidak valid.");
    // Alasan: satu baris, maks 120 karakter, tanpa awalan karakter formula spreadsheet.
    var reason = str(p.reason).replace(/[\r\n]+/g, " ").replace(/^[=+\-@\s]+/, "").slice(0, 120);

    var shP = ss.getSheetByName(SHEET_PENDAFTARAN);
    if (!shP || shP.getLastRow() < 2) return fail("E_NOT_FOUND", "Data pendaftaran tidak ditemukan.");
    var vals = shP.getRange(2, 1, shP.getLastRow() - 1, 14).getValues();
    var label = "Ditolak" + (reason ? " - " + reason : "");
    var n = 0;
    for (var i = 0; i < vals.length; i++) {
      if (isRequestRegistrationRow(vals[i], reqId) && !isRejected(str(vals[i][13]))) {
        shP.getRange(i + 2, 14).setValue(label); // kolom N = Validasi
        n++;
      }
    }
    if (!n) return fail("E_NOT_FOUND", "Request tidak ditemukan atau sudah ditolak sebelumnya.");
    SpreadsheetApp.flush();
    invalidatePublicReadCaches();
    return jsonOut({ status: "success", rejected_rows: n, request_id: reqId, message: "Request " + reqId + " ditolak (" + n + " peserta)." });
  } catch (err) {
    return fail("E_SERVER", "Gagal menolak request: " + err);
  }
}
function handleAdminDeleteSchedule(p) {
  try {
    var auth = requireAdminSession(p);
    if (!auth.ok) return fail(auth.code || "E_AUTH", auth.message);
    var ss = getSpreadsheet();
    var pwd = str(p.password || p.admin_password);
    if (!pwd) {
      return fail("E_PASSWORD_REQUIRED", "Password admin wajib dimasukkan kembali untuk menghapus jadwal.");
    }
    var pwdCheck = authenticateAdmin_("admin_delete_schedule_pwd", { username: auth.username, password: pwd });
    if (!pwdCheck.ok) {
      return fail(pwdCheck.code || "E_AUTH", pwdCheck.code === "E_RATE_LIMIT" ? pwdCheck.message : "Password admin salah! Penghapusan jadwal dibatalkan.");
    }

    var idJadwal = str(p.id_jadwal);
    var origAgenda = str(p.agenda || p.original_agenda);
    var cat = str(p.category || p.source_type || "internal").toLowerCase();
    if (!idJadwal && !origAgenda) {
      return fail("E_VALIDASI", "ID Jadwal yang akan dihapus tidak ditemukan.");
    }

    var target = resolveAdminTargetSheet(ss, cat);
    var sh = target.sheet;
    var lastRow = sh.getLastRow();
    if (lastRow < 2) {
      return fail("E_NOT_FOUND", "Data jadwal tidak ditemukan di sheet.");
    }

    var lastCol = Math.max(8, sh.getLastColumn());
    var vals = sh.getRange(2, 1, lastRow - 1, lastCol).getValues();
    var delRow = -1;

    for (var i = 0; i < vals.length; i++) {
      var rId = str(vals[i][0]);
      if (idJadwal && rId && rId.toLowerCase() === idJadwal.toLowerCase()) {
        delRow = i + 2;
        break;
      }
    }

    if (delRow === -1 && origAgenda) {
      var cAg = target.isEventSheet ? 3 : 6;
      for (var j = 0; j < vals.length; j++) {
        var rAg = str(vals[j][cAg]) || str(vals[j][5]) || str(vals[j][3]);
        if (rAg && rAg.toLowerCase() === origAgenda.toLowerCase()) {
          delRow = j + 2;
          break;
        }
      }
    }

    if (delRow === -1) {
      return fail("E_NOT_FOUND", "Jadwal '" + (idJadwal || origAgenda) + "' tidak ditemukan di sheet '" + target.sheetName + "'.");
    }

    sh.deleteRow(delRow);
    SpreadsheetApp.flush();
    invalidatePublicReadCaches();

    return jsonOut({
      status: "success",
      deleted_id: idJadwal,
      category: target.category,
      message: "Jadwal '" + (origAgenda || idJadwal) + "' berhasil dihapus secara permanen."
    });
  } catch (err) {
    return fail("E_SERVER", "Gagal menghapus jadwal: " + err);
  }
}

/* =========================================================================
 * OTOMATISASI PENGUNCIAN PENDAFTARAN H-1 (AUTO-LOCK SCHEDULES)
 * =========================================================================
 * Memeriksa seluruh jadwal pelatihan di sheet "Jadwal Pelatihan".
 * Jika tanggal mulai pelatihan telah memasuki batas H-1 (besok, hari H, atau telah lewat),
 * status jadwal otomatis diperbarui menjadi "Tutup (H-1)" di kolom Status Google Spreadsheet.
 */
function autoLockSchedulesH1() {
  try {
    var ss = getSpreadsheet();
    var tz = ss.getSpreadsheetTimeZone() || "Asia/Jakarta";
    var shJ = ss.getSheetByName(SHEET_JADWAL);
    if (!shJ) return "Sheet '" + SHEET_JADWAL + "' tidak ditemukan.";

    var all = loadJadwal(shJ, tz);
    if (!all.length) return "Tidak ada data jadwal di sheet '" + SHEET_JADWAL + "'.";

    var headerVals = shJ.getRange(1, 1, 1, Math.max(14, shJ.getLastColumn())).getValues()[0];
    var cStartHour = -1;
    for (var c = 0; c < headerVals.length; c++) {
      if (/^(start[\s_]?hour|jam[\s_]?mulai|waktu[\s_]?mulai)/i.test(str(headerVals[c]))) {
        cStartHour = c; break;
      }
    }
    var cStatus = -1;
    for (var c2 = 0; c2 < headerVals.length; c2++) {
      if (/^status/i.test(str(headerVals[c2]))) {
        cStatus = c2; break;
      }
    }
    if (cStatus === -1) cStatus = (cStartHour !== -1) ? 12 : 11;
    var colIdx1Based = cStatus + 1;

    var updatedCount = 0;
    var lockedList = [];

    for (var i = 0; i < all.length; i++) {
      var j = all[i];
      // Jika sudah ditutup manual atau dibatalkan, abaikan
      if (/tutup|selesai|closed|batal|cancel/i.test(j.status)) continue;

      if (isRegistrationClosedH1(j.startRaw, tz)) {
        var cell = shJ.getRange(j.row, colIdx1Based);
        if (!cell.getFormula()) {
          cell.setValue("Tutup (H-1)");
          updatedCount++;
          lockedList.push(j.agenda + " (" + (j.id || "Baris " + j.row) + ")");
        }
      }
    }

    SpreadsheetApp.flush();
    if (updatedCount > 0) invalidatePublicReadCaches();
    var msg = "Auto-Lock H-1 Selesai: " + updatedCount + " jadwal berhasil dikunci menjadi 'Tutup (H-1)'.";
    if (lockedList.length > 0) {
      msg += " Modul terkunci: " + lockedList.slice(0, 5).join(", ") + (lockedList.length > 5 ? " dkk." : "");
    }
    Logger.log(msg);
    return msg;
  } catch (err) {
    Logger.log("Error autoLockSchedulesH1: " + err);
    return "Gagal autoLock: " + err;
  }
}

/**
 * Pasang pemicu harian otomatis (Time-driven Trigger).
 * Fungsi ini cukup dijalankan sekali di Apps Script Editor untuk mengaktifkan
 * jadwal harian setiap malam pukul 00:00 (pergantian tanggal).
 */
function setupDailyAutoLockTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "autoLockSchedulesH1") {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }

  // Trigger 1: Pukul 12:00 siang (tepat saat batas cut-off 12 jam sebelum pergantian hari)
  ScriptApp.newTrigger("autoLockSchedulesH1")
    .timeBased()
    .everyDays(1)
    .atHour(12)
    .create();

  // Trigger 2: Pukul 00:00 tengah malam (pergantian hari)
  ScriptApp.newTrigger("autoLockSchedulesH1")
    .timeBased()
    .everyDays(1)
    .atHour(0)
    .create();

  var msg = "Pemicu otomatis Auto-Lock H-1 berhasil dipasang! Fungsi autoLockSchedulesH1 akan berjalan otomatis setiap hari pukul 12:00 siang (Cut-off H-1) dan pukul 00:00 tengah malam.";
  Logger.log(msg);
  return msg;
}

/**
 * =========================================================================
 * PENGELOLAAN DATA RUANGAN & BOOKING (roomList; booking tersimpan di Jadwal Pelatihan)
 * =========================================================================
 */
function loadRoomData(ss, tz) {
  var shList = ss.getSheetByName(SHEET_ROOM_LIST);
  var shUse = ss.getSheetByName(SHEET_ROOMS_USE);

  var roomList = [];
  if (shList && shList.getLastRow() >= 2) {
    var lastCol = Math.max(4, shList.getLastColumn());
    var headerVals = shList.getRange(1, 1, 1, lastCol).getValues()[0];
    function findColList(regex, defIdx) {
      for (var c = 0; c < headerVals.length; c++) {
        if (regex.test(str(headerVals[c]))) return c;
      }
      return defIdx;
    }
    var cName = findColList(/^(name|nama|nama[\s_]?ruangan|room|ruangan)/i, 0);
    var cCap = findColList(/^(capacity|kapasitas|kuota|seat)/i, 1);
    var cPic = findColList(/^(pic|penanggung[\s_]?jawab|pengelola)/i, 2);
    var cContact = findColList(/^(contact|kontak|no[\s_]?hp|telepon|wa)/i, 3);

    var rows = shList.getRange(2, 1, shList.getLastRow() - 1, lastCol).getValues();
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var name = str(r[cName]);
      if (!name) continue;
      roomList.push({
        name: name,
        capacity: Number(r[cCap]) || 0,
        pic: maskPhonesInText(r[cPic]) || "LnD",
        contact: maskPhone(r[cContact])
      });
    }
  }

  // Fallback default bila sheet roomList kosong
  if (!roomList.length) {
    roomList = [
      { name: "Gold Room 2", capacity: 20, pic: "LnD", contact: "" },
      { name: "Gold Room 3", capacity: 10, pic: "LnD", contact: "" },
      { name: "Gold Room 2 & 3", capacity: 30, pic: "LnD", contact: "" },
      { name: "GSG", capacity: 100, pic: "Aden & Site Service", contact: "" }
    ];
  }

  // Pre-load lookup map dari Jadwal Pelatihan, External_Training_Schedule, dan AGENDA_DILUAR_TRAINING
  var agendaMap = {};
  function populateAgendaMap(sheetName, cat, label) {
    try {
      var sh = ss.getSheetByName(sheetName);
      if (!sh || sh.getLastRow() < 2) return;
      var vals = sh.getDataRange().getValues();
      if (!vals || vals.length < 2) return;
      var h = vals[0];
      var cId = -1, cAgenda = -1, cPic = -1, cRoom = -1, cBatch = -1, cKuota = -1, cSisa = -1, cStatus = -1, cDur = -1, cStart = -1;
      for (var col = 0; col < h.length; col++) {
        var colName = str(h[col]).toLowerCase();
        if (/^(id_jadwal|id|booking_id)/i.test(colName) && cId === -1) cId = col;
        if (/^(agenda|nama_silabus|nama_pelatihan|nama_program|nama_agenda)/i.test(colName) && cAgenda === -1) cAgenda = col;
        if (/^(pic|trainer|nama_trainer|lembaga)/i.test(colName) && cPic === -1) cPic = col;
        if (/^(room|ruangan|location)/i.test(colName) && cRoom === -1) cRoom = col;
        if (/^(batch)/i.test(colName) && cBatch === -1) cBatch = col;
        if (/^(kuota|kuota_peserta)/i.test(colName) && cKuota === -1) cKuota = col;
        if (/^(sisa|sisa_kuota)/i.test(colName) && cSisa === -1) cSisa = col;
        if (/^(status)/i.test(colName) && cStatus === -1) cStatus = col;
        if (/^(duration_hour|duration|durasi)/i.test(colName) && cDur === -1) cDur = col;
        if (/^(start[\s_]?hour|jam_mulai|jam)/i.test(colName) && cStart === -1) cStart = col;
      }
      for (var rowIdx = 1; rowIdx < vals.length; rowIdx++) {
        var rData = vals[rowIdx];
        var idKey = cId !== -1 ? str(rData[cId]) : "";
        if (!idKey) continue;
        agendaMap[idKey] = {
          agenda: cAgenda !== -1 ? str(rData[cAgenda]) : "",
          pic: cPic !== -1 ? str(rData[cPic]) : "",
          room: cRoom !== -1 ? str(rData[cRoom]) : "",
          batch: cBatch !== -1 ? str(rData[cBatch]) : "",
          kuota: cKuota !== -1 ? Number(rData[cKuota]) || 0 : 0,
          sisa_kuota: cSisa !== -1 ? Number(rData[cSisa]) || 0 : 0,
          status: cStatus !== -1 ? str(rData[cStatus]) : "CONFIRMED",
          duration: cDur !== -1 ? (Number(rData[cDur]) || 2) : 2,
          start_hour: cStart !== -1 ? str(rData[cStart]) : "08:00",
          category: cat,
          category_label: label
        };
      }
    } catch (eMap) {
      // Abaikan jika sheet terkait tidak ada
    }
  }

  populateAgendaMap(SHEET_JADWAL, "internal", "Internal Training");
  populateAgendaMap(SHEET_EXTERNAL_SCHEDULE, "external", "External Training");
  populateAgendaMap(SHEET_AGENDA_LUAR, "agenda", "Agenda Luar Training");

  var roomsUse = [];
  if (shUse && shUse.getLastRow() >= 2) {
    var lastColUse = Math.max(6, shUse.getLastColumn());
    var hUse = shUse.getRange(1, 1, 1, lastColUse).getValues()[0];
    function findColUse(regex, defIdx) {
      for (var c = 0; c < hUse.length; c++) {
        if (regex.test(str(hUse[c]))) return c;
      }
      return defIdx;
    }
    var cNo = findColUse(/^(no|nomor)/i, 0);
    var cId = findColUse(/^(agenda_id|id_jadwal|id|booking_id)/i, 1);
    var cDate = findColUse(/^(date|tanggal)/i, 2);
    var cRoom = findColUse(/^(room|ruangan)/i, 3);
    var cHour = findColUse(/^(hour|jam|start[\s_]?hour|waktu)/i, 4);
    var cDuration = findColUse(/^(duration|durasi|durasi[\s_]?jam)/i, 5);

    var uRows = shUse.getRange(2, 1, shUse.getLastRow() - 1, lastColUse).getValues();
    for (var j = 0; j < uRows.length; j++) {
      var ur = uRows[j];
      var dateVal = ur[cDate];
      var dStr = dateVal ? fmtDate(dateVal, tz) : "";
      var idVal = str(ur[cId]);
      var hourVal = str(ur[cHour]);
      var roomVal = cRoom !== -1 ? str(ur[cRoom]) : "";
      var durVal = cDuration !== -1 ? (Number(ur[cDuration]) || 2) : 2;
      if (!dStr && !idVal && !hourVal) continue;

      var info = agendaMap[idVal] || {};

      // Normalisasi jam mulai dan hitung jam selesai dari hour + duration
      var rawStart = hourVal || info.start_hour || "08.00";
      var sClean = String(rawStart).trim().replace(".", ":");
      if (sClean.indexOf("-") !== -1) sClean = sClean.split("-")[0].trim();
      var sParts = sClean.split(":");
      var sH = Number(sParts[0]) || 8;
      var sM = sParts.length > 1 ? (Number(sParts[1]) || 0) : 0;
      var totalMinutes = (sH * 60) + sM + Math.round(durVal * 60);
      var endH = Math.floor(totalMinutes / 60) % 24;
      var endM = totalMinutes % 60;
      var startStr = (sH < 10 ? "0" + sH : "" + sH) + ":" + (sM < 10 ? "0" + sM : "" + sM);
      var endStr = (endH < 10 ? "0" + endH : "" + endH) + ":" + (endM < 10 ? "0" + endM : "" + endM);

      roomsUse.push({
        no: str(ur[cNo]) || String(j + 1),
        agenda_id: idVal,
        id: idVal,
        date: dStr,
        room: roomVal || info.room || "",
        hour: hourVal,
        start_hour: startStr,
        end_hour: endStr,
        duration: durVal,
        agenda: info.agenda || idVal,
        pic: maskPhonesInText(info.pic || "-"),
        batch: info.batch || "",
        kuota: info.kuota || 0,
        sisa_kuota: info.sisa_kuota != null ? info.sisa_kuota : (info.kuota || 0),
        category: info.category || "custom",
        category_label: info.category_label || "Penggunaan Ruangan",
        status: info.status || "CONFIRMED"
      });
    }
  }

  return {
    room_list: roomList,
    rooms_use: roomsUse,
    total_rooms: roomList.length
  };
}

function roomOverlapKey_(name) {
  return str(name).toLowerCase().replace(/[^a-z0-9]/g, "");
}
function roomsConflict_(rA, rB) {
  var a = roomOverlapKey_(rA), b = roomOverlapKey_(rB);
  if (!a || !b) return false;
  if (a === b) return true;
  var aComb = a.indexOf("goldroom2") !== -1 && a.indexOf("3") !== -1;
  var bComb = b.indexOf("goldroom2") !== -1 && b.indexOf("3") !== -1;
  if (aComb && (b === "goldroom2" || b === "goldroom3")) return true;
  if (bComb && (a === "goldroom2" || a === "goldroom3")) return true;
  return false;
}

function handleAddRoomUse(p) {
  try {
    var auth = requireAdminSession(p);
    if (!auth.ok) return fail(auth.code || "E_AUTH", auth.message);
    var ss = getSpreadsheet();
    var tz = ss.getSpreadsheetTimeZone() || "Asia/Jakarta";
    var shJ = ss.getSheetByName(SHEET_JADWAL);
    if (!shJ) return fail("E_SHEET_JADWAL", "Sheet '" + SHEET_JADWAL + "' tidak ditemukan.");

    var usageType = str(p.usage_type).toLowerCase();
    if (usageType !== "training" && usageType !== "non_training") {
      return fail("E_VALIDASI", "Pilih kegunaan Training atau Non-Training.");
    }
    var roomVal = cleanText_(p.room || p.ruangan, 80);
    var agenda = cleanText_(p.agenda, 150);
    var pic = cleanText_(p.pic, 100) || "Belum ditentukan";
    var contact = cleanText_(p.contact || p.kontak, 40);
    var rawDate = str(p.date || p.tanggal);
    var dObj = parseDateInputForSheet(rawDate);
    var rawHour = str(p.hour || p.jam || p.start_hour);
    var durationVal = Number(p.duration || p.durasi);
    if (!roomVal || !agenda || !rawDate || !(dObj instanceof Date) || isNaN(dObj.getTime())) {
      return fail("E_VALIDASI", "Ruangan, tanggal, dan agenda wajib diisi dengan benar.");
    }
    if (!/^([01]?\d|2[0-3])[:.][0-5]\d$/.test(rawHour) ||
        !isFinite(durationVal) || durationVal < 0.5 || durationVal > 24) {
      return fail("E_VALIDASI", "Jam mulai atau durasi booking tidak valid.");
    }

    var schedules = loadJadwal(shJ, tz);
    var linkedId = usageType === "training" ? str(p.agenda_id || p.id_jadwal) : "";
    var linked = null;
    if (linkedId && linkedId !== "custom") {
      for (var i = 0; i < schedules.length; i++) {
        if (schedules[i].id.toLowerCase() === linkedId.toLowerCase()) {
          linked = schedules[i];
          break;
        }
      }
    }

    // Cek bentrok ruangan dan rentang jam dengan jadwal aktif pada tanggal yang sama
    var cleanHour = rawHour.replace(".", ":");
    var hParts = cleanHour.split(":");
    var reqStartMin = (parseInt(hParts[0], 10) * 60) + parseInt(hParts[1], 10);
    var reqEndMin = reqStartMin + Math.round(durationVal * 60);
    var reqDayIso = Utilities.formatDate(dObj, tz, "yyyy-MM-dd");
    for (var ci = 0; ci < schedules.length; ci++) {
      var sc = schedules[ci];
      if (/batal|cancel/i.test(sc.status)) continue;
      if (linked && sc.id && sc.id.toLowerCase() === linked.id.toLowerCase()) continue;
      if (!roomsConflict_(roomVal, sc.room)) continue;
      var sStartObj = parseDateInputForSheet(sc.startRaw);
      var sEndObj = parseDateInputForSheet(sc.endRaw) || sStartObj;
      if (!(sStartObj instanceof Date) || isNaN(sStartObj.getTime())) continue;
      var sStartIso = Utilities.formatDate(sStartObj, tz, "yyyy-MM-dd");
      var sEndIso = (sEndObj instanceof Date && !isNaN(sEndObj.getTime())) ? Utilities.formatDate(sEndObj, tz, "yyyy-MM-dd") : sStartIso;
      if (reqDayIso < sStartIso || reqDayIso > sEndIso) continue;
      var scStartMin = (sc.startMinutes != null && sc.startMinutes < 1440) ? sc.startMinutes : 480;
      var scDurHr = sc.bookingDuration || parseInt(sc.dHour, 10) || 8;
      var scEndMin = scStartMin + Math.round(Math.min(24, Math.max(0.5, scDurHr)) * 60);
      if (reqStartMin < scEndMin && reqEndMin > scStartMin) {
        return fail("E_ROOM_CONFLICT", "Ruangan '" + roomVal + "' sudah terpakai oleh '" + sc.agenda + "' pada tanggal " + reqDayIso + " (" + sc.startHour + ").");
      }
    }
    var note = cleanText_(p.notes || p.keterangan, 300);
    var bookingLine = "[BOOKING RUANGAN] Kegunaan: " +
      (usageType === "training" ? "Training" : "Non-Training") +
      "; Durasi Booking: " + durationVal + " jam" +
      (linked ? "; Terkait Jadwal: " + linked.id : "") +
      (contact ? "; Kontak: " + contact.replace(/[\r\n]+/g, " ") : "") +
      (note ? "; Catatan: " + note.replace(/[\r\n]+/g, " ") : "");
    var previousDescription = linked
      ? str(linked.deskripsi).replace(/^\[BOOKING RUANGAN\][^\r\n]*(?:\r?\n)?/i, "")
      : "";
    var description = bookingLine + (previousDescription ? "\n" + previousDescription : "");
    var saveItem = {
      category: "internal",
      id_jadwal: linked ? linked.id : "AUTO",
      original_id: linked ? linked.id : "",
      start: rawDate,
      end: rawDate,
      duration_day: 1,
      duration_hour: Math.ceil(durationVal),
      start_hour: cleanHour,
      agenda: agenda,
      pic: pic,
      room: roomVal,
      batch: linked ? linked.batch : "Booking Ruangan",
      kuota: linked ? linked.kuota : 0,
      sisa_kuota: linked ? linked.sisaRaw : 0,
      status: linked ? linked.status : "Tutup (Booking Ruangan)",
      deskripsi: description,
      status_jadwal: linked ? linked.statusJadwal : ""
    };
    var saved = saveSingleScheduleToSheet(ss, tz, saveItem, linked ? "edit" : "add", 0);
    saved.is_room_booking = true;
    saved.usage_type = usageType;
    saved.linked_schedule_id = linked ? linked.id : "";
    SpreadsheetApp.flush();
    invalidatePublicReadCaches();

    return jsonOut({
      status: "success",
      message: "Booking ruangan berhasil dicatat di sheet " + SHEET_JADWAL,
      schedule: saved
    });
  } catch (err) {
    return fail("E_SERVER", "Gagal menyimpan pemakaian ruangan: " + err);
  }
}

/**
 * UTILITAS (jalankan manual dari editor Apps Script, TIDAK otomatis):
 * Mengisi kolom ID_Jadwal yang kosong pada sheet Jadwal (mis. baris rencana Desember)
 * dengan format JADWAL-YYYY-MM-N, melanjutkan nomor terbesar yang sudah ada untuk bulan tsb.
 * Baris tanpa ID tidak bisa didaftari / dibuka detailnya dengan benar di frontend.
 */
function fillMissingScheduleIds() {
  var ss = getSpreadsheet(), sh = ss.getSheetByName(SHEET_JADWAL);
  if (!sh) throw new Error("Sheet '" + SHEET_JADWAL + "' tidak ditemukan.");
  var tz = ss.getSpreadsheetTimeZone() || "Asia/Jakarta";
  var last = sh.getLastRow();
  if (last < 2) return 0;
  var vals = sh.getRange(2, 1, last - 1, 7).getValues(); // A..G : ID, START, END, ..., AGENDA
  var maxByYm = {};
  vals.forEach(function (r) {
    var m = str(r[0]).match(/^JADWAL-(\d{4})-(\d{2})-(\d+)$/i);
    if (m) { var k = m[1] + "-" + m[2]; maxByYm[k] = Math.max(maxByYm[k] || 0, +m[3]); }
  });
  var filled = 0;
  for (var i = 0; i < vals.length; i++) {
    var id = str(vals[i][0]), agenda = str(vals[i][6]);
    if (id || !agenda || !vals[i][1]) continue;
    var ym = Utilities.formatDate(new Date(vals[i][1]), tz, "yyyy-MM");
    maxByYm[ym] = (maxByYm[ym] || 0) + 1;
    sh.getRange(i + 2, 1).setValue("JADWAL-" + ym + "-" + maxByYm[ym]);
    filled++;
  }
  Logger.log("ID_Jadwal terisi: " + filled + " baris.");
  return filled;
}