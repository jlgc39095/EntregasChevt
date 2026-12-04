/*************************************************
 * CRM de Entregas — Chevrolet Mazatlán (v2)
 * Backend en Google Apps Script.
 *
 * INSTRUCCIONES PARA LUIS:
 * 1. Edita los tres valores de CONFIG marcados como CAMBIA-ESTO
 *    (clave del equipo, usuario y contraseña de administrador).
 * 2. Pega todo este archivo en el editor de Apps Script del proyecto
 *    y vuelve a implementar (Deploy > Manage deployments > editar la
 *    implementación web existente) para que la URL /exec no cambie.
 * 3. La primera vez crea solo el archivo de datos en Drive
 *    (crm_entregas_data.json). No necesitas crear nada a mano.
 *************************************************/

const CONFIG = {
  CLAVE_ACCESO: 'CAMBIA-ESTO-CLAVE-DEL-EQUIPO',
  ADMIN_USUARIO: 'CAMBIA-ESTO-USUARIO-ADMIN',
  ADMIN_PASSWORD: 'CAMBIA-ESTO-PASSWORD-ADMIN',
  ARCHIVO_DATOS: 'crm_entregas_data.json',
  ZONA_HORARIA: 'America/Mazatlan',
  MAX_CITAS_DIA: 3,
  HORARIOS: ['16:00', '17:00', '18:00'] // solo tarde, una entrega por horario
};

// ---------- Utilidades de respuesta ----------
function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function datasetVacio_() {
  return { asesores: [], expedientes: [], citas: [] };
}

function datasetVacioCheck_(d) {
  return (!d.asesores || d.asesores.length === 0) &&
         (!d.expedientes || d.expedientes.length === 0) &&
         (!d.citas || d.citas.length === 0);
}

// ---------- Almacenamiento: UN JSON en Drive ----------
function obtenerArchivo_() {
  const archivos = DriveApp.getFilesByName(CONFIG.ARCHIVO_DATOS);
  if (archivos.hasNext()) return archivos.next();
  return DriveApp.createFile(CONFIG.ARCHIVO_DATOS, JSON.stringify(datasetVacio_()), MimeType.PLAIN_TEXT);
}

function leerDatos_() {
  try {
    const contenido = obtenerArchivo_().getBlob().getDataAsString();
    const datos = JSON.parse(contenido);
    return {
      asesores: Array.isArray(datos.asesores) ? datos.asesores : [],
      expedientes: Array.isArray(datos.expedientes) ? datos.expedientes : [],
      citas: Array.isArray(datos.citas) ? datos.citas : []
    };
  } catch (e) {
    return datasetVacio_();
  }
}

function guardarDatos_(datos) {
  obtenerArchivo_().setContent(JSON.stringify(datos));
}

// Serializa las escrituras para que dos guardados simultáneos no se pisen.
function conLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

// ---------- Validaciones ----------
function esAdmin_(body) {
  return body.usuario === CONFIG.ADMIN_USUARIO && body.password === CONFIG.ADMIN_PASSWORD;
}

function hoyStr_() {
  return Utilities.formatDate(new Date(), CONFIG.ZONA_HORARIA, 'yyyy-MM-dd');
}

function mananaStr_() {
  const partes = hoyStr_().split('-');
  const d = new Date(Number(partes[0]), Number(partes[1]) - 1, Number(partes[2]));
  d.setDate(d.getDate() + 1);
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

// Reglas de negocio de agendado. Devuelve un mensaje de error o null si todo está bien.
function validarCita_(datos, cita) {
  if (!cita || !cita.fecha || !cita.hora) return 'Faltan datos de la cita.';
  if (CONFIG.HORARIOS.indexOf(cita.hora) === -1) return 'Horario no válido: las entregas son a las 4, 5 o 6 pm.';
  if (cita.fecha <= hoyStr_()) return 'Las entregas se agendan a partir de mañana, nunca el mismo día.';
  const delDia = datos.citas.filter(c => c.fecha === cita.fecha && c.id !== cita.id);
  if (delDia.some(c => c.hora === cita.hora)) return 'Ese horario ya está ocupado.';
  if (delDia.length >= CONFIG.MAX_CITAS_DIA) return 'El día ya tiene el máximo de 3 entregas.';
  const exp = datos.expedientes.find(e => e.id === cita.expedienteId);
  if (exp && exp.accesorios && String(exp.accesorios).toLowerCase().indexOf('polarizado') !== -1 && cita.fecha === mananaStr_()) {
    return 'El polarizado requiere un día extra de taller: no se puede agendar mañana.';
  }
  return null;
}

// Para upsertExpediente: si el expediente ya existe y SOLO cambia el campo
// «completado» (estado Listo), basta la clave del equipo. Cualquier otro
// cambio (o un expediente nuevo) exige credenciales de administrador.
function soloCambiaEstado_(actual, entrante) {
  const claves = {};
  Object.keys(actual || {}).forEach(k => claves[k] = true);
  Object.keys(entrante || {}).forEach(k => claves[k] = true);
  return Object.keys(claves).every(k => {
    if (k === 'completado') return true;
    return String(actual[k] == null ? '' : actual[k]) === String(entrante[k] == null ? '' : entrante[k]);
  });
}

function upsertEn_(lista, item) {
  const i = lista.findIndex(x => x.id === item.id);
  if (i >= 0) lista[i] = item; else lista.push(item);
}

// ---------- Endpoints ----------
function doGet(e) {
  if (e && e.parameter && e.parameter.accion === 'ping') {
    return jsonOut_({ ok: true, version: 2 });
  }
  return jsonOut_({ ok: false });
}

function doPost(e) {
  let body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return jsonOut_({ ok: false, error: 'json_invalido' });
  }

  // La clave del equipo se valida en CADA petición.
  if (!body || body.clave !== CONFIG.CLAVE_ACCESO) {
    return jsonOut_({ ok: false, error: 'clave_invalida' });
  }

  const accion = body.accion;

  if (accion === 'cargar') {
    const datos = leerDatos_();
    return jsonOut_({ ok: true, asesores: datos.asesores, expedientes: datos.expedientes, citas: datos.citas });
  }

  if (accion === 'loginAdmin') {
    return jsonOut_(esAdmin_(body) ? { ok: true } : { ok: false, error: 'admin_invalido' });
  }

  if (accion === 'semilla') {
    return conLock_(() => {
      const datos = leerDatos_();
      if (!datasetVacioCheck_(datos)) {
        return jsonOut_({ ok: false, error: 'no_vacio', asesores: datos.asesores, expedientes: datos.expedientes, citas: datos.citas });
      }
      const nuevos = {
        asesores: Array.isArray(body.asesores) ? body.asesores : [],
        expedientes: Array.isArray(body.expedientes) ? body.expedientes : [],
        citas: Array.isArray(body.citas) ? body.citas : []
      };
      guardarDatos_(nuevos);
      return jsonOut_({ ok: true, asesores: nuevos.asesores, expedientes: nuevos.expedientes, citas: nuevos.citas });
    });
  }

  const accionesAdmin = ['upsertAsesor', 'deleteAsesor', 'deleteExpediente'];
  const accionesClave = ['upsertCita', 'deleteCita', 'upsertExpediente'];
  if (accionesAdmin.indexOf(accion) === -1 && accionesClave.indexOf(accion) === -1) {
    return jsonOut_({ ok: false, error: 'accion_desconocida' });
  }

  return conLock_(() => {
    const datos = leerDatos_();
    const conDataset = (extra) => jsonOut_(Object.assign({}, extra, {
      asesores: datos.asesores, expedientes: datos.expedientes, citas: datos.citas
    }));

    if (accionesAdmin.indexOf(accion) !== -1 && !esAdmin_(body)) {
      return conDataset({ ok: false, error: 'admin_invalido' });
    }

    switch (accion) {
      case 'upsertAsesor':
        if (!body.asesor || !body.asesor.id) return conDataset({ ok: false, error: 'datos_invalidos' });
        upsertEn_(datos.asesores, body.asesor);
        break;

      case 'deleteAsesor':
        datos.asesores = datos.asesores.filter(a => a.id !== body.id);
        break;

      case 'upsertExpediente': {
        if (!body.expediente || !body.expediente.id) return conDataset({ ok: false, error: 'datos_invalidos' });
        const actual = datos.expedientes.find(x => x.id === body.expediente.id);
        const requiereAdmin = !actual || !soloCambiaEstado_(actual, body.expediente);
        if (requiereAdmin && !esAdmin_(body)) return conDataset({ ok: false, error: 'admin_invalido' });
        upsertEn_(datos.expedientes, body.expediente);
        break;
      }

      case 'deleteExpediente':
        datos.expedientes = datos.expedientes.filter(x => x.id !== body.id);
        datos.citas = datos.citas.filter(c => c.expedienteId !== body.id);
        break;

      case 'upsertCita': {
        const errorRegla = validarCita_(datos, body.cita);
        if (errorRegla) return conDataset({ ok: false, error: 'regla', mensaje: errorRegla });
        upsertEn_(datos.citas, body.cita);
        break;
      }

      case 'deleteCita':
        datos.citas = datos.citas.filter(c => c.id !== body.id);
        break;
    }

    guardarDatos_(datos);
    return conDataset({ ok: true });
  });
}
